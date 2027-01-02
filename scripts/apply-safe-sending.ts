/**
 * Applies the conservative Gmail warm-up profile used in the final report.
 *
 * Usage:
 *   npx tsx scripts/apply-safe-sending.ts             # limits/guard only
 *   npx tsx scripts/apply-safe-sending.ts --enable    # also enable sending
 *   npx tsx scripts/apply-safe-sending.ts --disable   # also disable sending
 */
import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

async function main(): Promise<void> {
  const { getSetting, setSetting, closeDb } = await import("../lib/db");
  const enable = process.argv.includes("--enable");
  const disable = process.argv.includes("--disable");

  const values: Record<string, string> = {
    daily_send_limit: "5",
    hourly_send_limit: "1",
    send_delay_ms: "30000",
    max_emails_per_prospect: "1",
    deliverability_guard_enabled: "true",
  };
  if (enable) values.sending_enabled = "true";
  if (disable) values.sending_enabled = "false";

  for (const [key, value] of Object.entries(values)) {
    await setSetting(key, value);
  }

  const keys = [
    "daily_send_limit",
    "hourly_send_limit",
    "send_delay_ms",
    "max_emails_per_prospect",
    "deliverability_guard_enabled",
    "sending_enabled",
  ];
  const after: Record<string, string> = {};
  for (const key of keys) after[key] = await getSetting(key, "");
  console.log(JSON.stringify({ applied: values, after }, null, 2));
  await closeDb();
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
