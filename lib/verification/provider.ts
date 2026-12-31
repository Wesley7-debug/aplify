import { getVerificationProviderName } from "@/lib/autonomy";

export type EmailVerificationStatus =
  | "valid"
  | "invalid"
  | "risky"
  | "catch_all"
  | "unknown"
  | "pending"
  | "provider_error";

export interface ProviderVerificationResult {
  status: EmailVerificationStatus;
  provider: string;
  outcome: string;
  retryable: boolean;
  detail: Record<string, unknown>;
}

/**
 * Optional external verification provider adapter.
 *
 * The built-in DNS/MX + SMTP verification is the default and needs no API key.
 * If EMAIL_VERIFICATION_PROVIDER is configured to a non-builtin name, the app
 * calls the owner-supplied HTTP endpoint in EMAIL_VERIFICATION_PROVIDER_API_URL
 * with `{ "email": "..." }` and expects JSON containing a `status` field
 * (`valid`, `invalid`, `risky`, `catch_all` or `unknown`). No provider is
 * assumed or silently selected, and paid provider terms are the owner's.
 */
export async function runExternalVerificationProvider(
  email: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ProviderVerificationResult | null> {
  const provider = await getVerificationProviderName();
  if (!provider || provider === "builtin") return null;

  const endpoint = (process.env.EMAIL_VERIFICATION_PROVIDER_API_URL ?? "").trim();
  if (!/^https?:\/\//i.test(endpoint)) {
    return {
      status: "provider_error",
      provider,
      outcome: "provider_not_configured",
      retryable: false,
      detail: { error: "EMAIL_VERIFICATION_PROVIDER_API_URL is not configured." },
    };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? Number(process.env.EMAIL_VERIFICATION_PROVIDER_TIMEOUT_MS || 10_000);
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(process.env.EMAIL_VERIFICATION_PROVIDER_API_KEY
          ? { Authorization: `Bearer ${process.env.EMAIL_VERIFICATION_PROVIDER_API_KEY}` }
          : {}),
      },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs >= 500 ? timeoutMs : 10_000),
    });
    const raw = await response.text();
    if (!response.ok) {
      return {
        status: response.status >= 500 || response.status === 429 ? "provider_error" : "unknown",
        provider,
        outcome: `http_${response.status}`,
        retryable: response.status >= 500 || response.status === 429,
        detail: { httpStatus: response.status, body: raw.slice(0, 300) },
      };
    }
    let parsed: Record<string, unknown> = {};
    try {
      const json = JSON.parse(raw) as unknown;
      if (json && typeof json === "object" && !Array.isArray(json)) parsed = json as Record<string, unknown>;
    } catch {
      return {
        status: "provider_error",
        provider,
        outcome: "invalid_json",
        retryable: true,
        detail: { body: raw.slice(0, 300) },
      };
    }
    const rawStatus = String(parsed.status ?? parsed.result ?? parsed.state ?? "").trim().toLowerCase();
    const mapped: EmailVerificationStatus =
      ["valid", "deliverable", "ok", "safe"].includes(rawStatus)
        ? "valid"
        : ["invalid", "undeliverable", "bounced", "rejected"].includes(rawStatus)
          ? "invalid"
          : ["risky", "risky_email", "role", "disposable"].includes(rawStatus)
            ? "risky"
            : ["catch_all", "catch-all", "accept_all", "accept-all"].includes(rawStatus)
              ? "catch_all"
              : ["provider_error", "error"].includes(rawStatus)
                ? "provider_error"
                : "unknown";
    return {
      status: mapped,
      provider,
      outcome: rawStatus || "unknown",
      retryable: mapped === "provider_error",
      detail: parsed,
    };
  } catch (error) {
    return {
      status: "provider_error",
      provider,
      outcome: "request_failed",
      retryable: true,
      detail: { error: error instanceof Error ? error.message : String(error) },
    };
  }
}

export function statusFromSmtpOutcome(outcome: string | undefined, passed: boolean, retryable: boolean): EmailVerificationStatus {
  if (passed) return "valid";
  if (outcome === "catch_all") return "catch_all";
  if (outcome === "rejected") return "invalid";
  if (outcome === "temp_failure") return retryable ? "pending" : "unknown";
  return "unknown";
}

export function statusFromStageReason(reason: string | null | undefined): EmailVerificationStatus {
  const text = (reason ?? "").toLowerCase();
  if (text.includes("syntax") || text.includes("junk") || text.includes("disposable") || text.includes("placeholder")) {
    return "invalid";
  }
  if (text.includes("nxdomain") || text.includes("null mx") || text.includes("no mx") || text.includes("mx recheck failed")) {
    return "invalid";
  }
  if (text.includes("smtp rejected")) return "invalid";
  if (text.includes("catch-all")) return "catch_all";
  if (text.includes("temporary") || text.includes("dns") || text.includes("unavailable")) return "unknown";
  return "unknown";
}
