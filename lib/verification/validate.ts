import { isRoleAddress } from "@/lib/osm/email";

/**
 * Pure email syntax/normalisation/junk checks used by verification Stage 1.
 * Nothing here claims a mailbox exists.
 */

const DISPOSABLE_DOMAINS = new Set([
  "10minutemail.com",
  "20minutemail.com",
  "33mail.com",
  "anonbox.net",
  "burnermail.io",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getairmail.com",
  "getnada.com",
  "guerrillamail.com",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "mailcatch.com",
  "maildrop.cc",
  "mailinator.com",
  "mailnesia.com",
  "mailnull.com",
  "mintemail.com",
  "mohmal.com",
  "mytrashmail.com",
  "sharklasers.com",
  "spam4.me",
  "spamgourmet.com",
  "temp-mail.org",
  "tempail.com",
  "tempmail.com",
  "tempmail.net",
  "tempmailo.com",
  "tempr.email",
  "throwawaymail.com",
  "trash-mail.com",
  "trashmail.com",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
  "grr.la",
  "pokemail.net",
  "discard.email",
]);

const PLACEHOLDER_DOMAINS = [
  "example.com",
  "example.org",
  "example.net",
  "example.edu",
  "domain.com",
  "yourdomain.com",
  "your-domain.com",
  "placeholder.com",
  "test.com",
  "email.com",
  "localhost",
  "sentry.io",
  "wixpress.com",
  "sentry-next.wixpress.com",
];

const BAD_LOCAL = /^(noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster|abuse|hostmaster|root|webmaster)$/i;
const HASH_LOCAL = /^[a-f0-9]{16,}$/i;
const UUID_LOCAL = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const IMAGE_TLD = /\.(png|jpe?g|gif|svg|webp|avif|ico|css|js|woff2?|ttf|map)$/i;
const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD = /^[a-z]{2,63}$/i;

export function normalizeEmailAddress(raw: string): string {
  if (typeof raw !== "string") return "";
  const value = raw.trim().replace(/^mailto:/i, "").split(/[?;,]/)[0]?.trim().toLowerCase() ?? "";
  return value;
}

export function validateEmailSyntax(raw: string): { valid: boolean; normalized: string; reason?: string } {
  const normalized = normalizeEmailAddress(raw);
  if (!normalized) return { valid: false, normalized, reason: "Empty email address." };
  if (normalized.length > 254) return { valid: false, normalized, reason: "Address is longer than 254 characters." };
  if (/\s/.test(normalized)) return { valid: false, normalized, reason: "Address contains whitespace." };
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at !== normalized.indexOf("@")) {
    return { valid: false, normalized, reason: "Malformed address or missing @" };
  }
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (local.length > 64) return { valid: false, normalized, reason: "Local part is longer than 64 characters." };
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return { valid: false, normalized, reason: "Malformed local part." };
  }
  if (!LOCAL_PART.test(local)) return { valid: false, normalized, reason: "Local part contains invalid characters." };
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return { valid: false, normalized, reason: "Malformed domain." };
  }
  const labels = domain.split(".");
  if (labels.length < 2) return { valid: false, normalized, reason: "Domain has no public suffix." };
  if (!labels.every((label) => DOMAIN_LABEL.test(label))) {
    return { valid: false, normalized, reason: "Domain contains invalid labels." };
  }
  if (!TLD.test(labels[labels.length - 1] ?? "")) {
    return { valid: false, normalized, reason: "Invalid top-level domain." };
  }
  return { valid: true, normalized };
}

export function isDisposableDomain(domain: string): boolean {
  const value = domain.toLowerCase().replace(/\.$/, "");
  if (DISPOSABLE_DOMAINS.has(value)) return true;
  // Subdomains of known disposable providers.
  for (const disposable of DISPOSABLE_DOMAINS) {
    if (value.endsWith(`.${disposable}`)) return true;
  }
  return /(^|\.)(tempmail|trashmail|mailinator|yopmail|guerrillamail|10minutemail|throwaway)[a-z0-9-]*\./i.test(
    value,
  );
}

export function isPlaceholderDomain(domain: string): boolean {
  const value = domain.toLowerCase().replace(/\.$/, "");
  return PLACEHOLDER_DOMAINS.some((bad) => value === bad || value.endsWith(`.${bad}`));
}

export interface JunkCheck {
  junk: boolean;
  reason?: string;
  disposable?: boolean;
  isRole?: boolean;
}

export function checkEmailJunk(normalized: string): JunkCheck {
  const [local = "", domain = ""] = normalized.split("@");
  const isRole = isRoleAddress(normalized);
  if (!local || !domain) return { junk: true, reason: "Malformed address." };
  if (BAD_LOCAL.test(local)) return { junk: true, reason: "System/no-reply mailbox.", isRole };
  if (HASH_LOCAL.test(local) || UUID_LOCAL.test(local)) {
    return { junk: true, reason: "Looks like a generated hash address.", isRole };
  }
  if (IMAGE_TLD.test(domain)) return { junk: true, reason: "Domain is a static asset filename.", isRole };
  if (isPlaceholderDomain(domain)) {
    return { junk: true, reason: "Placeholder or test domain.", isRole };
  }
  if (isDisposableDomain(domain)) {
    return { junk: true, reason: "Disposable email domain.", disposable: true, isRole };
  }
  if (local.length < 2) return { junk: true, reason: "Local part is too short.", isRole };
  return { junk: false, isRole };
}
