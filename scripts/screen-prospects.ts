/**
 * Provider-backed prospect screening with conservative rate limiting.
 *
 * This uses the configured external verification provider (for example
 * EasyEmailAPI) and stores results in `leads` with status `screened`.
 * Free-plan syntax/MX-only results are stored as `risky`, not sendable `valid`.
 *
 * Usage:
 *   npx tsx scripts/screen-prospects.ts --limit=20 --delay-ms=6500
 */
import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

function numberArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const raw = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function main(): Promise<void> {
  const limit = Math.floor(numberArg("limit", 20));
  const delayMs = Math.floor(numberArg("delay-ms", 6500));
  const { closeDb } = await import("../lib/db");
  const { screenPendingWithProvider } = await import("../lib/verification/screen");

  console.log(`[screen] Starting provider screening: limit=${limit}, delayMs=${delayMs}`);
  const summary = await screenPendingWithProvider({
    limit,
    delayMs,
    log: (level, message, data) => {
      const suffix = data ? ` ${JSON.stringify(data)}` : "";
      console.log(`[screen:${level}] ${message}${suffix}`);
    },
  });
  console.log("[screen] Summary:", JSON.stringify(summary, null, 2));
  await closeDb();
}

void main().catch((error) => {
  console.error("[screen] Failed:", error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
