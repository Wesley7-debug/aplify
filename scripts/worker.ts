/**
 * Long-running background worker.
 *
 *   npm run worker
 *
 * Loads `.env.local` and drains the persistent `jobs` queue: discovery,
 * website qualification, two-stage email verification, campaign generation,
 * Gmail sending/sync and retention cleanup. Stop with Ctrl+C.
 */

import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  try {
    loadEnvFile(".env");
  } catch {
    // Shell environment variables are also accepted.
  }
}

function logLine(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  if (level === "error") console.error(line, data ?? "");
  else if (level === "warn") console.warn(line, data ?? "");
  else console.log(line, data ?? "");
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

async function main(): Promise<void> {
  const { closeDb } = await import("../lib/db");
  const { runWorkerLoop } = await import("../lib/worker");
  const controller = new AbortController();

  const stop = (signal: string) => {
    console.log(`\n[worker] ${signal} received; finishing current job and stopping…`);
    controller.abort();
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  if (process.platform === "win32") process.once("SIGBREAK", () => stop("SIGBREAK"));

  // A long-running background worker should survive stray rejected promises
  // from network/timer callbacks instead of silently dying until a manual
  // restart. Unexpected errors are logged and the main loop keeps polling.
  process.on("unhandledRejection", (reason) => {
    logLine("error", `Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  process.on("uncaughtException", (error) => {
    logLine("error", `Uncaught exception: ${error instanceof Error ? error.message : String(error)}`);
  });

  let restartDelayMs = 2_000;
  while (!controller.signal.aborted) {
    try {
      await runWorkerLoop({
        signal: controller.signal,
        pollMs: Number(process.env.WORKER_POLL_MS || 2000),
        log: logLine,
      });
      // runWorkerLoop returns normally only after the stop signal aborts it.
      break;
    } catch (error) {
      logLine("error", `Worker exited unexpectedly: ${error instanceof Error ? error.message : String(error)}`);
      await closeDb().catch(() => undefined);
      if (controller.signal.aborted) break;
      logLine("warn", `Restarting worker loop in ${Math.round(restartDelayMs / 1000)}s.`);
      await wait(restartDelayMs, controller.signal);
      restartDelayMs = Math.min(30_000, restartDelayMs * 2);
    }
  }
  await closeDb().catch(() => undefined);
}

void main().catch((error) => {
  console.error("Worker failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
