import { loadEnvFile } from "node:process";
import { DatabaseSync } from "node:sqlite";
import { ensureDb, closeDb } from "../lib/db";

try { loadEnvFile(".env.local"); } catch { /* optional */ }

async function main() {
  // This command intentionally resets only the local SQLite file. It never
  // touches a configured Turso database.
  process.env.TURSO_DATABASE_URL = "";
  process.env.APLIFY_DB_URL = "file:data/aplify.db";
  const file = new DatabaseSync("data/aplify.db");
  const tables = (file.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{name:string}>).map((r) => r.name);
  file.exec("PRAGMA foreign_keys=OFF");
  for (const table of tables) file.exec(`DROP TABLE IF EXISTS "${table.replaceAll('"', '""')}"`);
  file.exec("VACUUM");
  file.close();
  await ensureDb();
  await closeDb();
  console.log(`Local SQLite reset and schema initialized (${tables.length} old tables removed).`);
}

main().catch((error) => {
  console.error("Database reset failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
