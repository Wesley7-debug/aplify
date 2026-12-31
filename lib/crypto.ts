import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getAppSecret } from "@/lib/app-secrets";

/**
 * Credential encryption at rest (AES-256-GCM).
 *
 * Uses TOKEN_ENCRYPTION_KEY when provided; otherwise a securely generated local
 * key is created automatically. Gmail App Passwords are encrypted before they
 * touch the database and are never stored or logged in plaintext.
 */

function key(): Buffer {
  const secret = getAppSecret("TOKEN_ENCRYPTION_KEY");
  if (/^[0-9a-f]{64}$/i.test(secret)) return Buffer.from(secret, "hex");
  try {
    const decoded = Buffer.from(secret, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // fall through to hashing
  }
  return createHash("sha256").update(secret).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

export function decryptSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
