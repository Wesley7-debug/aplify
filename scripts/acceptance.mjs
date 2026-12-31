import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function expectStatus(url, expected, init = {}) {
  const response = await fetch(url, { redirect: "manual", ...init });
  if (response.status !== expected) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `${init.method ?? "GET"} ${url} expected ${expected}, got ${response.status}.${body ? ` Body: ${body.slice(0, 400)}` : ""}`,
    );
  }
  return response;
}

async function main() {
  if (!existsSync(path.join(root, ".next", "BUILD_ID"))) throw new Error("Run npm run build first.");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const tempDir = mkdtempSync(path.join(tmpdir(), "aplify-acceptance-"));
  const dbFile = path.join(tempDir, "acceptance.db");
  const adminPassword = "acceptance-admin-password";
  const cronSecret = "acceptance-cron-secret";
  const env = {
    ...process.env,
    NODE_ENV: "production",
    // Keep acceptance isolated from any real local/remote database and credentials.
    APLIFY_DB_URL: `file:${dbFile}`,
    TURSO_DATABASE_URL: "",
    TURSO_AUTH_TOKEN: "",
    APLIFY_SECRETS_FILE: path.join(tempDir, "secrets.json"),
    ADMIN_PASSWORD: adminPassword,
    ADMIN_SESSION_SECRET: "acceptance-admin-session-secret",
    UNSUBSCRIBE_SECRET: "acceptance-unsubscribe-secret",
    CRON_SECRET: cronSecret,
    TOKEN_ENCRYPTION_KEY: "",
    APP_BASE_URL: base,
  };
  const server = spawn(process.execPath, [nextBin, "start", "-p", String(port)], {
    cwd: root,
    env,
    stdio: "ignore",
  });
  try {
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const response = await fetch(`${base}/admin/login`, {
          redirect: "manual",
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        // server still starting
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!ready) throw new Error("Production server did not start.");

    // Private application boundary.
    const home = await expectStatus(base, 307);
    assert(
      home.headers.get("location")?.includes("/admin/login"),
      "Home did not redirect to the owner login.",
    );
    const adminPage = await expectStatus(`${base}/admin`, 307);
    assert(
      adminPage.headers.get("location")?.includes("/admin/login"),
      "Admin page did not require the owner session.",
    );
    await expectStatus(`${base}/admin/login`, 200);
    await expectStatus(`${base}/admin/setup`, 200);

    // Public setup status reports readiness without exposing secrets.
    const statusResponse = await expectStatus(`${base}/api/admin/status`, 200);
    const statusPayload = await statusResponse.json();
    assert(statusPayload.configured === true, "Admin status did not report configured state.");
    assert(statusPayload.setupRequired === false, "Admin status requested setup on a configured app.");
    assert(!("secret" in statusPayload), "Status endpoint leaked secret data.");
    await expectStatus(`${base}/api/admin/setup`, 409, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "attempted-takeover-password" }),
    });

    for (const endpoint of [
      "/api/health",
      "/api/admin/dashboard",
      "/api/gmail/connect",
      "/api/gmail/callback",
    ]) {
      await expectStatus(`${base}${endpoint}`, 401);
    }
    await expectStatus(`${base}/api/admin/actions`, 401, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    });

    // Cron endpoints reject missing or wrong secrets before touching data.
    await expectStatus(`${base}/api/cron/daily`, 401);
    await expectStatus(`${base}/api/cron/daily`, 401, {
      headers: { authorization: "Bearer wrong-secret" },
    });
    await expectStatus(`${base}/api/cron/worker`, 401);
    await expectStatus(`${base}/api/cron/worker`, 401, {
      headers: { "x-cron-secret": "wrong-secret" },
    });

    // Public unsubscribe links validate their own signed tokens.
    const unsubscribeResponse = await expectStatus(`${base}/api/unsubscribe?token=invalid`, 400);
    assert(
      (unsubscribeResponse.headers.get("content-type") ?? "").includes("text/html"),
      "Unsubscribe error was not HTML.",
    );

    // Owner login sets a signed session cookie; the session unlocks the admin API.
    await expectStatus(`${base}/api/admin/login`, 401, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    const login = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: adminPassword }),
      redirect: "manual",
    });
    assert(login.status === 200, `Owner login expected 200, got ${login.status}.`);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    assert(cookie.startsWith("aplify_admin="), "Owner login did not set the session cookie.");

    const adminHeaders = { cookie };
    const dashboard = await expectStatus(`${base}/api/admin/dashboard`, 200, { headers: adminHeaders });
    const payload = await dashboard.json();
    const dashboardData = payload?.data;
    assert(payload?.ok === true && dashboardData, "Dashboard payload is missing data.");
    assert(dashboardData?.database?.kind === "local", "Acceptance did not use isolated local SQLite.");
    assert(dashboardData?.automation?.paused === false, "Dashboard payload is missing automation state.");
    assert("lastSuccessfulRunAt" in dashboardData.automation, "Dashboard automation health is incomplete.");
    assert(dashboardData?.settings?.daily_send_limit === "15", "Dashboard settings defaults are missing.");
    assert(dashboardData?.gmail?.host === "smtp.gmail.com", "Gmail SMTP host status is missing.");
    assert(dashboardData?.gmail?.configured === false, "Fresh install should report Gmail as not connected.");
    assert(!("redirectUri" in dashboardData.gmail), "Legacy OAuth fields are still exposed.");
    assert(Array.isArray(dashboardData?.recentRejections), "Rejection summaries are missing.");
    assert(dashboardData?.counts?.leads?.active === 0, "Fresh reset should have zero qualified leads.");
    assert(dashboardData?.discovery?.totalDiscovered === 0, "Fresh reset should have zero discovered businesses.");
    assert(dashboardData?.aiCampaigns?.autopilot === false, "Fresh reset should use manual AI approval mode.");
    assert(dashboardData?.aiCampaigns?.notes === "", "Fresh reset should have empty reusable AI notes.");
    assert(dashboardData?.aiCampaigns?.status?.fallbackAvailable === true, "AI template fallback status is missing.");
    assert(!("apiKey" in (dashboardData?.aiCampaigns?.status ?? {})), "AI status leaked an API key field.");
    assert(!("api_key" in (dashboardData?.aiCampaigns?.status ?? {})), "AI status leaked an API key field.");
    const adminHtml = await (await expectStatus(`${base}/admin`, 200, { headers: adminHeaders })).text();
    assert(adminHtml.includes("Aplify"), "Admin page HTML did not render.");
    await expectStatus(`${base}/api/health`, 200, { headers: adminHeaders });
    await expectStatus(`${base}/api/admin/actions`, 400, {
      method: "POST",
      headers: { ...adminHeaders, "content-type": "application/json" },
      body: JSON.stringify({ action: "not_a_real_action" }),
    });

    console.log(
      "Acceptance passed: private app boundaries, cron secret checks, public token validation, and owner login are enforced.",
    );
  } finally {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      server.kill("SIGTERM");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // temp cleanup is best effort
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
