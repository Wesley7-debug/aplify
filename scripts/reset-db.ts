import { loadEnvFile } from "node:process";
import { DatabaseSync } from "node:sqlite";
import { createClient } from "@libsql/client/web";
import { closeDb, ensureDb, query } from "../lib/db";

try {
  loadEnvFile(".env.local");
} catch {
  // optional
}

const remoteUrl = (process.env.TURSO_DATABASE_URL ?? "").trim();
const remoteToken = (process.env.TURSO_AUTH_TOKEN ?? "").trim();
const args = process.argv.slice(2);
const resetLocal = args.includes("--local") || args.includes("--all") || args.length === 0;
const resetRemote = args.includes("--remote") || args.includes("--all");

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function resetLocalDatabase(): Promise<number> {
  const file = new DatabaseSync("data/aplify.db");
  const tables = (
    file
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  file.exec("PRAGMA foreign_keys=OFF");
  for (const table of tables) {
    file.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
  }
  file.exec("VACUUM");
  file.close();

  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  process.env.APLIFY_DB_URL = "file:data/aplify.db";
  await ensureDb();
  await closeDb();
  return tables.length;
}

async function resetRemoteDatabase(): Promise<number> {
  const url = remoteUrl;
  const authToken = remoteToken;
  if (!url) {
    throw new Error("TURSO_DATABASE_URL is not configured; cannot reset the remote database.");
  }
  const client = createClient({ url, authToken: authToken || undefined });
  let tableCount = 0;
  try {
    const result = await client.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    const tables = result.rows.map((row) => String(row.name));
    tableCount = tables.length;
    for (const table of tables) {
      await client.execute(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
    }
  } finally {
    client.close();
  }

  process.env.TURSO_DATABASE_URL = url;
  if (authToken) process.env.TURSO_AUTH_TOKEN = authToken;
  process.env.APLIFY_DB_URL = "";
  await ensureDb();
  const counts = await Promise.all([
    query<{ n: number }>("SELECT COUNT(*) AS n FROM businesses"),
    query<{ n: number }>("SELECT COUNT(*) AS n FROM leads"),
    query<{ n: number }>("SELECT COUNT(*) AS n FROM email_verification_queue"),
  ]);
  await closeDb();
  console.log(
    `Remote database reset (${tableCount} old tables removed): businesses=${Number(counts[0][0]?.n ?? 0)}, leads=${Number(counts[1][0]?.n ?? 0)}, queue=${Number(counts[2][0]?.n ?? 0)}.`,
  );
  return tableCount;
}

async function main() {
  if (!resetLocal && !resetRemote) {
    console.log("Usage: npm run db:reset -- [--local] [--remote] [--all]");
    return;
  }
  if (resetLocal) {
    const removed = await resetLocalDatabase();
    const counts = await query<{ businesses: number; leads: number; queue: number; version: string }>(
      `SELECT
         (SELECT COUNT(*) FROM businesses) AS businesses,
         (SELECT COUNT(*) FROM leads) AS leads,
         (SELECT COUNT(*) FROM email_verification_queue) AS queue,
         (SELECT value FROM settings WHERE key = 'schema_version') AS version`,
    );
    await closeDb();
    const row = counts[0];
    console.log(
      `Local SQLite reset (${removed} old tables removed): schema=${row?.version ?? "?"}, businesses=${Number(row?.businesses ?? 0)}, leads=${Number(row?.leads ?? 0)}, queue=${Number(row?.queue ?? 0)}.`,
    );
  }
  if (resetRemote) {
    try {
      await resetRemoteDatabase();
    } catch (error) {
      // Keep local reset result useful even when no remote database is configured.
      if (/not configured/i.test(error instanceof Error ? error.message : String(error))) {
        console.log("Remote reset skipped: TURSO_DATABASE_URL is not configured.");
        return;
      }
      throw error;
    }
  }
}

main().catch((error) => {
  console.error("Database reset failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
