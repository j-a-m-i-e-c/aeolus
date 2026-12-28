import logger from "../logger.js";
import type { Server } from "node:http";

interface ShutdownPlan {
  stopAdmission: () => void;
  storageShutdown: AbortController;
  server: Pick<Server, "close">;
  closeWebSockets: () => void;
  cleanup: [name: string, close: () => void | Promise<void>][];
}

// A failed close must not skip the remaining services.
// Keep each attempt inside the same shutdown deadline and never retry it.
async function cleanupStep(step: string, close: () => void | Promise<void>): Promise<void> {
  try {
    await close();
  } catch {
    logger.error({ step }, "Error during shutdown cleanup");
  }
}

export function installShutdown({ stopAdmission, storageShutdown, server, closeWebSockets, cleanup }: ShutdownPlan): void {
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info("Shutting down Aeolus...");

    // Force exit after 5 seconds if cleanup hangs
    const forceExitTimeout = setTimeout(() => {
      logger.warn("Shutdown timeout reached (5s), forcing exit");
      process.exit(0);
    }, 5000);
    forceExitTimeout.unref();

    try {
      // 1. Stop automation admission before waiting for open HTTP requests.
      // Queued manual runs settle now, including callers waiting on those requests.
      stopAdmission();
      // Release history readers and paused downloads before waiting for HTTP shutdown.
      storageShutdown.abort();
      // Upgraded sockets keep the HTTP close callback pending. Ask them to
      // close as soon as we stop accepting connections, while HTTP drains.
      const drained = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });

      await cleanupStep("WebSocket", closeWebSockets);
      await drained;

      for (const [step, close] of cleanup) await cleanupStep(step, close);
    } catch {
      logger.error({ step: "admission and HTTP drain" }, "Error during shutdown cleanup");
    } finally {
      clearTimeout(forceExitTimeout);
      process.exit(0);
    }
  };

  const onSignal = () => {
    shutdown().catch(err => {
      logger.error(err, "Failed to initiate shutdown");
      process.exit(1);
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}
