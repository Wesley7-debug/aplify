import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { getAppSecret } from "@/lib/app-secrets";
import { getSetting, nowIso, setSetting } from "@/lib/db";

/**
 * Admin session helpers.
 *
 * Sessions are signed with ADMIN_SESSION_SECRET (auto-generated locally when
 * absent). The owner password can come from ADMIN_PASSWORD (env) or from a
 * one-time setup wizard that stores a scrypt hash in the settings table.
 */

export const ADMIN_COOKIE = "aplify_admin";
export const ADMIN_SESSION_SECONDS = 12 * 60 * 60;
export const ADMIN_PASSWORD_MIN_LENGTH = 10;

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

function encoder(): TextEncoder {
  return new TextEncoder();
}

function toBase64Url(bytes: ArrayBuffer | Buffer): string {
  const source = bytes instanceof Buffer ? bytes : new Uint8Array(bytes);
  const binary = String.fromCharCode(...source);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function secret(): string {
  return getAppSecret("ADMIN_SESSION_SECRET");
}

/** True when an owner password is configured via environment. */
export function adminConfigured(): boolean {
  return Boolean((process.env.ADMIN_PASSWORD ?? "").trim());
}

/** True when either the env password or a stored setup hash exists. */
export async function hasAdminPasswordConfigured(): Promise<boolean> {
  if (adminConfigured()) return true;
  const stored = await getSetting("admin_password_hash", "");
  return Boolean(stored);
}

async function sign(payload: string): Promise<string | null> {
  const keyValue = secret();
  if (!keyValue) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder().encode(keyValue),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder().encode(payload));
  return toBase64Url(signature);
}

export async function createSessionToken(): Promise<string | null> {
  const expiresAt = Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECONDS;
  const payload = `v1:${expiresAt}`;
  const signature = await sign(payload);
  if (!signature) return null;
  return `${expiresAt}.${signature}`;
}

export async function verifySessionToken(token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const [expiresRaw, signature] = token.split(".");
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || !signature) return false;
  if (expiresAt <= Math.floor(Date.now() / 1000)) return false;

  const expected = await sign(`v1:${expiresAt}`);
  if (!expected || expected.length !== signature.length) return false;

  // Constant-time comparison of the two signatures.
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  }
  return mismatch === 0;
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: ADMIN_SESSION_SECONDS,
  };
}

/** Length-safe comparison for the submitted env password. */
export function passwordMatches(candidate: string): boolean {
  const expected = process.env.ADMIN_PASSWORD ?? "";
  if (!expected) return false;
  const length = Math.max(candidate.length, expected.length);
  let mismatch = candidate.length ^ expected.length;
  for (let index = 0; index < length; index += 1) {
    mismatch |= (candidate.charCodeAt(index) || 0) ^ (expected.charCodeAt(index) || 0);
  }
  return mismatch === 0;
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

async function verifyStoredHash(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1], "base64url");
    const expected = Buffer.from(parts[2], "base64url");
    const actual = await scrypt(password, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Verify the submitted owner password against env or the setup-wizard hash. */
export async function verifyAdminPassword(candidate: string): Promise<boolean> {
  if (!candidate) return false;
  if (adminConfigured()) return passwordMatches(candidate);
  const stored = await getSetting("admin_password_hash", "");
  if (!stored) return false;
  return verifyStoredHash(candidate, stored);
}

/**
 * One-time owner setup. Refuses once an env password or stored hash exists so
 * the setup endpoint cannot be used to take over an initialized installation.
 */
export async function setInitialAdminPassword(password: string): Promise<void> {
  if (await hasAdminPasswordConfigured()) {
    throw new Error("Admin is already configured. Sign in with the existing password.");
  }
  if (typeof password !== "string" || password.length < ADMIN_PASSWORD_MIN_LENGTH) {
    throw new Error(`Password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters.`);
  }
  if (password.length > 200) throw new Error("Password is too long.");
  await setSetting("admin_password_hash", await hashPassword(password));
  await setSetting("admin_password_set_at", nowIso());
}
