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

  try {
    await runWorkerLoop({
      signal: controller.signal,
      pollMs: Number(process.env.WORKER_POLL_MS || 2000),
      log(level, message, data) {
        const line = `[${new Date().toISOString()}] [${level}] ${message}`;
        if (level === "error") console.error(line, data ?? "");
        else if (level === "warn") console.warn(line, data ?? "");
        else console.log(line, data ?? "");
      },
    });
  } finally {
    await closeDb().catch(() => undefined);
  }
}

void main().catch((error) => {
  console.error("Worker failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
