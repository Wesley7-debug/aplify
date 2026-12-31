import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Application secret management.
 *
 * Environment variables still win when explicitly provided (useful for hosted
 * deployments and tests). On a fresh local install, missing signing/encryption
 * keys are generated once and stored in a private local file so the owner does
 * not have to invent or copy multiple unrelated secrets.
 *
 * Secrets are never logged and never returned to the browser.
 */

export const APP_SECRET_NAMES = [
  "ADMIN_SESSION_SECRET",
  "UNSUBSCRIBE_SECRET",
  "TOKEN_ENCRYPTION_KEY",
  "CRON_SECRET",
] as const;

export type AppSecretName = (typeof APP_SECRET_NAMES)[number];

type SecretFile = Partial<Record<AppSecretName, string>>;

let cachedPath: string | null = null;
let cachedFile: SecretFile | null = null;

export function secretsFilePath(): string {
  const configured = (process.env.APLIFY_SECRETS_FILE ?? "").trim();
  if (configured) return path.resolve(configured);
  return path.join(process.cwd(), ".aplify", "secrets.json");
}

function isSecretName(value: string): value is AppSecretName {
  return (APP_SECRET_NAMES as readonly string[]).includes(value);
}

function readFileSecrets(filePath: string): SecretFile {
  if (cachedPath === filePath && cachedFile) return cachedFile;
  let parsed: SecretFile = {};
  if (existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      for (const name of APP_SECRET_NAMES) {
        if (typeof raw[name] === "string" && raw[name]) parsed[name] = raw[name];
      }
    } catch {
      // A corrupt local file is regenerated below rather than crashing startup.
      parsed = {};
    }
  }
  cachedPath = filePath;
  cachedFile = parsed;
  return parsed;
}

function writeFileSecrets(filePath: string, value: SecretFile): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(temp, 0o600);
  } catch {
    // Best effort on platforms that do not support POSIX modes.
  }
  renameSync(temp, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best effort.
  }
  cachedPath = filePath;
  cachedFile = value;
}

/**
 * Resolve one application secret. Env vars take precedence; otherwise a
 * cryptographically random 32-byte value is generated and persisted locally.
 */
export function getAppSecret(name: AppSecretName): string {
  const fromEnv = (process.env[name] ?? "").trim();
  if (fromEnv) return fromEnv;

  const filePath = secretsFilePath();
  const stored = readFileSecrets(filePath);
  if (stored[name]) return stored[name] as string;

  const generated = randomBytes(32).toString("hex");
  const next: SecretFile = { ...stored, [name]: generated };
  try {
    writeFileSecrets(filePath, next);
  } catch {
    // Read-only filesystem: keep working for this process. The dashboard will
    // still work and hosted deployments should provide env vars explicitly.
    if (cachedPath === filePath) cachedFile = next;
  }
  return generated;
}

export function ensureAppSecrets(): void {
  for (const name of APP_SECRET_NAMES) getAppSecret(name);
}

/** Safe status summary for diagnostics; never includes secret values. */
export function secretsStatus(): {
  file: string;
  env: Record<AppSecretName, boolean>;
  local: Record<AppSecretName, boolean>;
} {
  const filePath = secretsFilePath();
  const stored = readFileSecrets(filePath);
  const env = {} as Record<AppSecretName, boolean>;
  const local = {} as Record<AppSecretName, boolean>;
  for (const name of APP_SECRET_NAMES) {
    env[name] = Boolean((process.env[name] ?? "").trim());
    local[name] = Boolean(stored[name]);
  }
  return { file: filePath, env, local };
}

export { isSecretName };
