import { createHmac, timingSafeEqual } from "node:crypto";
import { getAppSecret } from "@/lib/app-secrets";
import { normalizeEmailAddress } from "@/lib/verification/validate";

function secret(): string {
  return getAppSecret("UNSUBSCRIBE_SECRET");
}

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

export interface UnsubscribeTokenPayload {
  email: string;
  businessKey: string;
}

export function createUnsubscribeToken(email: string, businessKey: string): string {
  const payload = Buffer.from(
    JSON.stringify({ e: normalizeEmailAddress(email), b: businessKey }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function verifyUnsubscribeToken(token: string): UnsubscribeTokenPayload | null {
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  let expected: string;
  try {
    expected = sign(payload);
  } catch {
    return null;
  }
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      e?: unknown;
      b?: unknown;
    };
    if (typeof parsed.e !== "string" || typeof parsed.b !== "string") return null;
    const email = normalizeEmailAddress(parsed.e);
    if (!email) return null;
    return { email, businessKey: parsed.b };
  } catch {
    return null;
  }
}

export function unsubscribeUrl(email: string, businessKey: string): string {
  const base = (process.env.APP_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
  const token = createUnsubscribeToken(email, businessKey);
  return `${base}/api/unsubscribe?token=${encodeURIComponent(token)}`;
}
