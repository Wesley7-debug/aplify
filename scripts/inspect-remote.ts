import { loadEnvFile } from "node:process";
import { createClient } from "@libsql/client/web";
loadEnvFile(".env.local");
async function main() {
  const url = process.env.TURSO_DATABASE_URL ?? "";
  const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
  const result = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const tables = [];
  for (const row of result.rows) {
    const name = String(row.name);
    const count = await client.execute(`SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`);
    tables.push({ name, rows: Number(count.rows[0]?.n ?? 0) });
  }
  console.log(JSON.stringify({ host: new URL(url).host, tables }));
  client.close();
}
void main().catch((error) => { console.error(error instanceof Error ? error.message : "Remote inspect failed"); process.exitCode = 1; });
