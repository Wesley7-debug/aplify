import { checkEmailJunk, validateEmailSyntax } from "@/lib/verification/validate";
import {
  defaultDnsResolver,
  lookupDomainDns,
  type DnsResolver,
} from "@/lib/verification/dns";
import { probeMailbox, type SmtpProbeOptions, type SmtpProbeResult } from "@/lib/verification/smtp";

export interface StageResult {
  passed: boolean;
  retryable: boolean;
  reason: string | null;
  checks: Record<string, unknown>;
}

export interface VerificationDeps {
  resolver?: DnsResolver;
  smtpProbe?: (options: SmtpProbeOptions) => Promise<SmtpProbeResult>;
  smtpEnabled?: boolean;
  smtpTimeoutMs?: number;
  smtpPort?: number;
}

function truthy(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

/**
 * Stage 1 — syntax, normalization, junk/disposable checks, and domain/MX DNS.
 * No SMTP is attempted and no shared DNS cache survives between stages.
 */
export async function stage1Verify(rawEmail: string, deps: VerificationDeps = {}): Promise<StageResult> {
  const syntax = validateEmailSyntax(rawEmail);
  const checks: Record<string, unknown> = {
    stage: 1,
    checkedAt: new Date().toISOString(),
    rawLength: typeof rawEmail === "string" ? rawEmail.length : 0,
  };
  if (!syntax.valid) {
    return { passed: false, retryable: false, reason: syntax.reason ?? "Invalid email syntax.", checks: { ...checks, syntax: false } };
  }
  const email = syntax.normalized;
  const domain = email.split("@")[1] ?? "";
  const junk = checkEmailJunk(email);
  checks.email = email;
  checks.domain = domain;
  checks.syntax = true;
  checks.isRole = Boolean(junk.isRole);
  checks.disposable = Boolean(junk.disposable);
  checks.junk = junk.junk;
  if (junk.junk) {
    return { passed: false, retryable: false, reason: junk.reason ?? "Junk email address.", checks };
  }

  const resolver = deps.resolver ?? defaultDnsResolver;
  const dns = await lookupDomainDns(domain, resolver);
  checks.dns = {
    status: dns.status,
    error: dns.error,
    mx: dns.mx,
    nullMx: dns.nullMx,
    a: dns.a,
    aaaa: dns.aaaa,
  };
  if (dns.error) {
    return { passed: false, retryable: true, reason: "DNS lookup unavailable.", checks };
  }
  if (dns.status === 3) {
    return { passed: false, retryable: false, reason: "Email domain does not exist (NXDOMAIN).", checks };
  }
  if (dns.nullMx) {
    return { passed: false, retryable: false, reason: "Domain publishes a null MX record (does not accept mail).", checks };
  }
  if (dns.mx.length === 0) {
    return { passed: false, retryable: false, reason: "Domain publishes no MX records.", checks };
  }
  checks.mxHosts = dns.mx.map((record) => record.host);
  return { passed: true, retryable: false, reason: null, checks };
}

/**
 * Stage 2 — independent DNS/MX recheck and SMTP mailbox signal.
 * Only a non-catch-all SMTP acceptance produces a high-confidence pass.
 */
export async function stage2Verify(rawEmail: string, deps: VerificationDeps = {}): Promise<StageResult> {
  const syntax = validateEmailSyntax(rawEmail);
  const checks: Record<string, unknown> = {
    stage: 2,
    checkedAt: new Date().toISOString(),
  };
  if (!syntax.valid) {
    return { passed: false, retryable: false, reason: syntax.reason ?? "Invalid email syntax.", checks: { ...checks, syntax: false } };
  }
  const email = syntax.normalized;
  const domain = email.split("@")[1] ?? "";
  const junk = checkEmailJunk(email);
  checks.email = email;
  checks.domain = domain;
  if (junk.junk) {
    return { passed: false, retryable: false, reason: junk.reason ?? "Junk email address.", checks };
  }

  const resolver = deps.resolver ?? defaultDnsResolver;
  const dns = await lookupDomainDns(domain, resolver);
  checks.dns = {
    status: dns.status,
    error: dns.error,
    mx: dns.mx,
    nullMx: dns.nullMx,
    a: dns.a,
    aaaa: dns.aaaa,
  };
  if (dns.error) {
    return { passed: false, retryable: true, reason: "DNS recheck unavailable.", checks };
  }
  if (dns.status === 3 || dns.nullMx || dns.mx.length === 0) {
    return { passed: false, retryable: false, reason: "Domain/MX recheck failed.", checks };
  }

  const smtpEnabled = deps.smtpEnabled ?? truthy(process.env.VERIFICATION_SMTP_ENABLED, true);
  if (!smtpEnabled) {
    return {
      passed: false,
      retryable: false,
      reason: "SMTP verification is disabled; mailbox status is uncertain and cannot enter the high-confidence pool.",
      checks: { ...checks, smtp: { enabled: false } },
    };
  }

  const smtpProbe = deps.smtpProbe ?? probeMailbox;
  const timeoutMs =
    deps.smtpTimeoutMs ??
    Number(process.env.VERIFICATION_SMTP_TIMEOUT_MS || process.env.SMTP_VERIFY_TIMEOUT_MS || 8000);
  const probe = await smtpProbe({
    email,
    mxHosts: dns.mx.map((record) => record.host),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000,
    port: deps.smtpPort ?? Number(process.env.SMTP_VERIFY_PORT || 25),
    testCatchAll: true,
  });
  checks.smtp = probe;

  switch (probe.outcome) {
    case "accepted":
      return {
        passed: true,
        retryable: false,
        reason: null,
        checks: { ...checks, mailbox: "smtp_accepted", confidence: "high" },
      };
    case "rejected":
      return {
        passed: false,
        retryable: false,
        reason: `SMTP rejected recipient (${probe.code ?? "no code"}).`,
        checks: { ...checks, mailbox: "rejected" },
      };
    case "catch_all":
      return {
        passed: false,
        retryable: false,
        reason: "Catch-all domain: mailbox cannot be confirmed.",
        checks: { ...checks, mailbox: "catch_all" },
      };
    case "temp_failure":
      return {
        passed: false,
        retryable: true,
        reason: `Temporary SMTP failure (${probe.code ?? "no code"}).`,
        checks: { ...checks, mailbox: "temp_failure" },
      };
    case "unknown":
    case "blocked":
    default: {
      // A network/timeout failure is an infrastructure problem, not evidence
      // that the mailbox is bad. Keep the row retryable instead of purging a
      // whole backlog because outbound port 25 is temporarily unavailable.
      const infrastructureError = Boolean(probe.error);
      if (infrastructureError) {
        return {
          passed: false,
          retryable: true,
          reason: `SMTP verification unavailable (${probe.error ?? probe.outcome}); the address will be retried.`,
          checks: { ...checks, mailbox: "verification_unavailable", infrastructure: true },
        };
      }
      return {
        passed: false,
        retryable: false,
        reason: `Mailbox could not be verified (${probe.outcome}). Uncertain addresses are rejected from the high-confidence pool.`,
        checks: { ...checks, mailbox: "unknown" },
      };
    }
  }
}
