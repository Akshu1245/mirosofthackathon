import { logger } from "../../_core/logger";
import { closePool } from "../../_core/dbPool";
import { redis } from "../../_core/cache";
import { startScanWorker, stopScanWorker } from "./scanWorker";
import { startWebhookWorker, stopWebhookWorker } from "./webhookWorker";
import { startEmailWorker, stopEmailWorker } from "./emailWorker";
import { startTelemetryWorker, stopTelemetryWorker } from "./telemetryWorker";
import { startPrScanWorker, stopPrScanWorker } from "./prScanWorker";

const CONCURRENCY = parseInt(process.env.WORKER_CONCURRENCY ?? "3", 10) || 3;

logger.info({ concurrency: CONCURRENCY }, "[Workers] Starting worker process");

// Start all workers only if Redis is available
if (process.env.REDIS_URL) {
  startScanWorker();
  startWebhookWorker();
  startEmailWorker();
  startTelemetryWorker();
  startPrScanWorker();
} else {
  logger.info(
    "[Workers] Running in mock/offline mode — not starting BullMQ workers (PR scans will use in-memory fallback if triggered)",
  );
}

// Graceful shutdown: let running jobs finish (BullMQ Worker.close waits for
// them), then close the DB pool. A hard deadline keeps us inside the platform's
// kill window; jobs still running then are retried by BullMQ (stalled-job check).
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS || 25_000);
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal, timeoutMs: SHUTDOWN_TIMEOUT_MS }, "[Workers] Shutting down");

  const forceTimer = setTimeout(() => {
    logger.error("[Workers] Shutdown timed out; forcing exit");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceTimer.unref?.();

  const results = await Promise.allSettled([
    stopScanWorker(),
    stopWebhookWorker(),
    stopEmailWorker(),
    stopTelemetryWorker(),
    stopPrScanWorker(),
  ]);
  const failed = results.filter((r) => r.status === "rejected");
  for (const r of failed) {
    logger.warn({ err: (r as PromiseRejectedResult).reason }, "[Workers] Worker failed to stop");
  }
  await closePool();
  await redis.quit().catch(() => redis.disconnect());

  clearTimeout(forceTimer);
  logger.info({ failed: failed.length }, "[Workers] All workers stopped");
  process.exit(failed.length > 0 ? 1 : 0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

logger.info("[Workers] Worker process ready");
