import { getVerificationProviderName } from "@/lib/autonomy";

export type EmailVerificationStatus =
  | "valid"
  | "unconfirmed"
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
function readStatusPath(payload: Record<string, unknown>, path: string): string {
  let current: unknown = payload;
  for (const part of path.split(".").map((item) => item.trim()).filter(Boolean)) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return "";
    if (!Object.prototype.hasOwnProperty.call(current, part)) return "";
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" || typeof current === "number" ? String(current) : "";
}

function providerStatus(payload: Record<string, unknown>): string {
  const statusPath = (process.env.EMAIL_VERIFICATION_PROVIDER_STATUS_PATH ?? "").trim();
  const fromPath = statusPath ? readStatusPath(payload, statusPath) : "";
  return (fromPath || String(payload.status ?? payload.result ?? payload.state ?? "")).trim().toLowerCase();
}

function mapEasyEmailApiResult(payload: Record<string, unknown>): ProviderVerificationResult | null {
  const looksLikeEasyEmailApi =
    "inbox_exists" in payload || "inbox_check_enabled" in payload || ("valid_mx" in payload && "score" in payload);
  if (!looksLikeEasyEmailApi) return null;

  const provider = "easyemailapi";
  const bool = (value: unknown): boolean => value === true || value === "true" || value === 1;
  const validFormat = bool(payload.valid);
  const validMx = bool(payload.valid_mx);
  const disposable = bool(payload.disposable);
  const catchAll = bool(payload.catch_all);
  const inboxCheckEnabled = bool(payload.inbox_check_enabled);
  const inboxExists = bool(payload.inbox_exists);

  let status: EmailVerificationStatus;
  let outcome: string;
  const retryable = false;

  if (disposable || !validFormat || !validMx) {
    status = "invalid";
    outcome = disposable ? "disposable" : !validFormat ? "invalid_format" : "invalid_mx";
  } else if (catchAll) {
    status = "catch_all";
    outcome = "catch_all";
  } else if (inboxCheckEnabled) {
    status = inboxExists ? "valid" : "invalid";
    outcome = inboxExists ? "inbox_exists" : "inbox_missing";
  } else {
    // The free plan validates syntax/MX and returns a score but explicitly
    // leaves inbox_check_enabled=false. That is useful screening evidence,
    // but it is not mailbox proof and must not enter automated sending.
    status = "risky";
    outcome = "mx_valid_inbox_check_disabled";
  }

  return { status, provider, outcome, retryable, detail: payload };
}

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
  const method = (process.env.EMAIL_VERIFICATION_PROVIDER_METHOD ?? "POST").trim().toUpperCase() === "GET" ? "GET" : "POST";
  const apiKey = (process.env.EMAIL_VERIFICATION_PROVIDER_API_KEY ?? "").trim();
  const keyQueryParam = (process.env.EMAIL_VERIFICATION_PROVIDER_KEY_QUERY_PARAM ?? "").trim();
  const emailParam = (process.env.EMAIL_VERIFICATION_PROVIDER_EMAIL_PARAM ?? "email").trim() || "email";

  let requestUrl = endpoint;
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = {
    method,
    signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs >= 500 ? timeoutMs : 10_000),
  };

  if (method === "GET") {
    const url = new URL(endpoint.replace("{email}", encodeURIComponent(email)));
    if (!endpoint.includes("{email}")) url.searchParams.set(emailParam, email);
    if (apiKey && keyQueryParam) url.searchParams.set(keyQueryParam, apiKey);
    requestUrl = url.toString();
  } else {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify({ email });
  }
  if (apiKey && !keyQueryParam) headers.Authorization = `Bearer ${apiKey}`;
  init.headers = headers;

  try {
    const response = await fetchImpl(requestUrl, init);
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
    const easyEmailApi = mapEasyEmailApiResult(parsed);
    if (easyEmailApi) return easyEmailApi;

    const rawStatus = providerStatus(parsed);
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
