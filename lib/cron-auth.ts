import { createHash, timingSafeEqual } from "node:crypto";
import { getAppSecret } from "@/lib/app-secrets";

export type CronAuthResult =
  | { ok: true }
  | { ok: false; status: number; message: string };

/**
 * Cron endpoints are public routes protected by their own shared secret
 * (`Authorization: Bearer <CRON_SECRET>` or `X-Cron-Secret`). They never rely
 * on the admin browser session. If no CRON_SECRET env var is set, a local
 * secret is generated automatically and can be read from the private local
 * secrets file when configuring an external scheduler.
 */
export function authorizeCron(request: Request): CronAuthResult {
  const secret = getAppSecret("CRON_SECRET");
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = /^bearer\s+/i.test(authorization) ? authorization.replace(/^bearer\s+/i, "").trim() : "";
  const token = bearer || (request.headers.get("x-cron-secret") ?? "").trim();
  if (!token) {
    return { ok: false, status: 401, message: "Cron authentication required." };
  }
  const provided = createHash("sha256").update(token).digest();
  const expected = createHash("sha256").update(secret).digest();
  if (!timingSafeEqual(provided, expected)) {
    return { ok: false, status: 401, message: "Invalid cron credentials." };
  }
  return { ok: true };
}
