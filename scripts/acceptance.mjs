import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function main() {
  if (!existsSync(path.join(root, ".next", "BUILD_ID"))) throw new Error("Run npm run build first.");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [nextBin, "start", "-p", String(port)], { cwd: root, env: { ...process.env, NODE_ENV: "production" }, stdio: "ignore" });
  try {
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      try { await fetch(base, { redirect: "manual", signal: AbortSignal.timeout(1000) }); ready = true; break; } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
    if (!ready) throw new Error("Production server did not start.");

    const home = await fetch(base, { redirect: "manual" });
    if (home.status !== 307 && home.status !== 308) throw new Error(`Expected private home redirect, got ${home.status}.`);
    if (!home.headers.get("location")?.includes("/admin/login")) throw new Error("Home did not redirect to owner login.");

    const login = await fetch(`${base}/admin/login`, { redirect: "manual" });
    if (!login.ok) throw new Error(`Login page returned ${login.status}.`);

    for (const endpoint of ["/api/search", "/api/history", "/api/admin/stats"]) {
      const response = await fetch(`${base}${endpoint}`, { redirect: "manual" });
      if (response.status !== 401) throw new Error(`${endpoint} was not private (HTTP ${response.status}).`);
    }
    console.log("Acceptance passed: login is public; app pages and lead/admin APIs require the owner session.");
  } finally {
    if (process.platform === "win32") spawn("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore" });
    else server.kill("SIGTERM");
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
