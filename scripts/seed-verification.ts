/**
 * Real prospect seeding helper.
 *
 * This does not fabricate records. It drains already-discovered rows from
 * `email_verification_queue` through the same verification pipeline used by
 * the worker, then reports actual lead counts. No campaign messages are sent.
 *
 * Usage:
 *   npx tsx scripts/seed-verification.ts --limit=25 --minutes=4 --concurrency=2
 */
import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

function argNumber(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const raw = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function main(): Promise<void> {
  const limit = Math.floor(argNumber("limit", 25));
  const minutes = argNumber("minutes", 4);
  const concurrency = Math.floor(argNumber("concurrency", 2));

  const { closeDb, query } = await import("../lib/db");
  const { processVerificationQueue } = await import("../lib/verification/queue");

  const before = await query<{ queue: number; leads: number; valid: number }>(`
    SELECT
      (SELECT COUNT(*) FROM email_verification_queue WHERE final_status = 'pending') AS queue,
      (SELECT COUNT(*) FROM leads) AS leads,
      (SELECT COUNT(*) FROM leads WHERE status = 'active' AND email_status = 'valid') AS valid
  `);

  console.log(`[seed] Starting verification batch: limit=${limit}, minutes=${minutes}, concurrency=${concurrency}`);
  console.log(`[seed] Before:`, before[0]);

  const summary = await processVerificationQueue({
    workerId: "seed-verification-script",
    deadline: Date.now() + minutes * 60_000,
    concurrency,
    maxRows: limit,
    log: (level, message, data) => {
      const suffix = data ? ` ${JSON.stringify(data)}` : "";
      console.log(`[seed:${level}] ${message}${suffix}`);
    },
  });

  const after = await query<{ queue: number; leads: number; valid: number; invalid: number }>(`
    SELECT
      (SELECT COUNT(*) FROM email_verification_queue WHERE final_status = 'pending') AS queue,
      (SELECT COUNT(*) FROM leads) AS leads,
      (SELECT COUNT(*) FROM leads WHERE status = 'active' AND email_status = 'valid') AS valid,
      (SELECT COUNT(*) FROM leads WHERE status != 'active' OR email_status != 'valid') AS invalid
  `);

  console.log("[seed] Summary:", summary);
  console.log("[seed] After:", after[0]);
  await closeDb();
}

void main().catch((error) => {
  console.error("[seed] Failed:", error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
