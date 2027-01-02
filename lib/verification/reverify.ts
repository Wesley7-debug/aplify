import { nowIso, query, run } from "@/lib/db";
import { getVerificationExpiryDays } from "@/lib/autonomy";
import { suppressEmail } from "@/lib/suppressions";
import { stage1Verify, stage2Verify, type StageResult, type VerificationDeps } from "@/lib/verification/stages";
import {
  runExternalVerificationProvider,
  statusFromSmtpOutcome,
  statusFromStageReason,
  type EmailVerificationStatus,
} from "@/lib/verification/provider";

export interface ReverifyLeadRow {
  id: string;
  email: string;
  business_key: string;
  status: string;
  email_status: string;
  verification_expires_at: string | null;
  expires_at: string;
  qualification_score: number;
}

export interface ReverifyOutcome {
  outcome: "fresh" | "verified" | "invalid" | "retryable";
  status: EmailVerificationStatus;
  reason?: string;
}

function summarizeStage(result: StageResult): string {
  return JSON.stringify({
    passed: result.passed,
    retryable: result.retryable,
    reason: result.reason,
    checks: result.checks,
    reverifiedAt: nowIso(),
  });
}

/**
 * Re-verify one lead only when its cached verification has expired. Valid
 * results are cached for the configured expiry window; a fresh lead is never
 * checked again unnecessarily.
 */
export async function reverifyLead(
  lead: ReverifyLeadRow,
  options: { deps?: VerificationDeps; now?: Date; force?: boolean } = {},
): Promise<ReverifyOutcome> {
  const now = options.now ?? new Date();
  const nowText = now.toISOString();
  const storedExpiry = lead.verification_expires_at || lead.expires_at;
  const stale = options.force || !storedExpiry || Date.parse(storedExpiry) <= now.getTime();
  if (!stale && ["valid", "unconfirmed"].includes(lead.email_status) && lead.status === "active") {
    return { outcome: "fresh", status: lead.email_status as "valid" | "unconfirmed" };
  }
  const deps = options.deps ?? {};
  const stage1 = await stage1Verify(lead.email, deps);
  if (!stage1.passed) {
    const status = statusFromStageReason(stage1.reason);
    if (stage1.retryable) {
      if (lead.email_status === "unconfirmed") {
        const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
        await run(
          `UPDATE leads SET status = 'active', email_status = 'unconfirmed', stage1_summary = ?,
             verification_expires_at = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
          [summarizeStage(stage1), expiresAt, expiresAt, nowText, lead.id],
        );
        return { outcome: "fresh", status: "unconfirmed", reason: stage1.reason ?? undefined };
      }
      await run(
        `UPDATE leads SET email_status = ?, verification_provider = COALESCE(verification_provider, 'builtin'),
           stage1_summary = ?, updated_at = ? WHERE id = ?`,
        [status === "unknown" ? "provider_error" : status, summarizeStage(stage1), nowText, lead.id],
      );
      return { outcome: "retryable", status: status === "unknown" ? "provider_error" : status, reason: stage1.reason ?? undefined };
    }
    await run(
      `UPDATE leads SET status = 'invalid', email_status = ?, stage1_summary = ?, updated_at = ? WHERE id = ?`,
      [status, summarizeStage(stage1), nowText, lead.id],
    );
    await suppressEmail({
      email: lead.email,
      reason: "invalid_email",
      businessKey: lead.business_key,
      source: "lead_reverification",
      note: stage1.reason ?? "Email failed re-verification",
    }).catch(() => undefined);
    return { outcome: "invalid", status, reason: stage1.reason ?? undefined };
  }

  let provider = "builtin";
  let status: EmailVerificationStatus = "unknown";
  let stage2: StageResult;
  const external = await runExternalVerificationProvider(lead.email);
  if (external) {
    provider = external.provider;
    status = external.status;
    stage2 =
      external.status === "valid"
        ? { passed: true, retryable: false, reason: null, checks: { provider, outcome: external.outcome, result: external.detail } }
        : {
            passed: false,
            retryable: external.retryable,
            reason: `Verification provider returned ${external.status} (${external.outcome}).`,
            checks: { provider, outcome: external.outcome, result: external.detail },
          };
  } else {
    stage2 = await stage2Verify(lead.email, deps);
    const smtp = stage2.checks.smtp as { outcome?: string } | undefined;
    status = statusFromSmtpOutcome(smtp?.outcome, stage2.passed, stage2.retryable);
    if (!stage2.passed && /domain\/mx recheck failed/i.test(stage2.reason ?? "")) status = "invalid";
  }

  if (stage2.passed) {
    const expiryDays = await getVerificationExpiryDays();
    const expiresAt = new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000).toISOString();
    await run(
      `UPDATE leads
       SET status = 'active', email_status = 'valid', verified_at = ?, verification_expires_at = ?,
           expires_at = ?, verification_provider = ?, stage1_summary = ?, stage2_summary = ?, updated_at = ?
       WHERE id = ?`,
      [nowText, expiresAt, expiresAt, provider, summarizeStage(stage1), summarizeStage(stage2), nowText, lead.id],
    );
    return { outcome: "verified", status: "valid" };
  }

  if (status !== "invalid") {
    const expiryDays = await getVerificationExpiryDays();
    const expiresAt = new Date(now.getTime() + expiryDays * 24 * 60 * 60 * 1000).toISOString();
    await run(
      `UPDATE leads
       SET status = 'active', email_status = 'unconfirmed', verification_provider = ?,
           stage1_summary = ?, stage2_summary = ?, verification_expires_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ?`,
      [provider, summarizeStage(stage1), summarizeStage(stage2), expiresAt, expiresAt, nowText, lead.id],
    );
    return { outcome: "fresh", status: "unconfirmed", reason: stage2.reason ?? undefined };
  }

  await run(
    `UPDATE leads
     SET status = 'invalid', email_status = ?, verification_provider = ?, stage2_summary = ?, updated_at = ?
     WHERE id = ?`,
    [status, provider, summarizeStage(stage2), nowText, lead.id],
  );
  await suppressEmail({
    email: lead.email,
    reason: "invalid_email",
    businessKey: lead.business_key,
    source: "lead_reverification",
    note: stage2.reason ?? "Email failed re-verification",
  }).catch(() => undefined);
  return { outcome: "invalid", status, reason: stage2.reason ?? undefined };
}

export async function reverifyStaleLeads(options: {
  limit?: number;
  deadline?: number;
  deps?: VerificationDeps;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}): Promise<{ processed: number; verified: number; invalid: number; retryable: number; remaining: number }> {
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const deadline = options.deadline ?? Date.now() + 60_000;
  const now = nowIso();
  const rows = await query<ReverifyLeadRow>(
    `SELECT id, email, business_key, status, email_status, verification_expires_at, expires_at, qualification_score
     FROM leads
     WHERE status = 'active'
       AND (verification_expires_at IS NULL OR verification_expires_at <= ? OR expires_at <= ?)
     ORDER BY COALESCE(verification_expires_at, expires_at) ASC
     LIMIT ?`,
    [now, now, limit],
  );
  const summary = { processed: 0, verified: 0, invalid: 0, retryable: 0, remaining: 0 };
  for (const lead of rows) {
    if (Date.now() >= deadline - 250) break;
    summary.processed += 1;
    try {
      const result = await reverifyLead(lead, { deps: options.deps });
      if (result.outcome === "verified") summary.verified += 1;
      else if (result.outcome === "invalid") summary.invalid += 1;
      else if (result.outcome === "retryable") summary.retryable += 1;
    } catch (error) {
      summary.retryable += 1;
      options.log?.("warn", `Lead re-verification failed: ${error instanceof Error ? error.message : String(error)}`, {
        leadId: lead.id,
      });
    }
  }
  const remaining = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM leads
     WHERE status = 'active'
       AND (verification_expires_at IS NULL OR verification_expires_at <= ? OR expires_at <= ?)`,
    [now, now],
  );
  summary.remaining = Number(remaining[0]?.n ?? 0);
  return summary;
}

/** Final pre-send freshness check for a lead attached to a queued message. */
export async function ensureLeadFreshForSend(
  email: string,
  options: { deps?: VerificationDeps; now?: Date } = {},
): Promise<{ ok: boolean; outcome: string; reason?: string }> {
  const rows = await query<ReverifyLeadRow>(
    `SELECT id, email, business_key, status, email_status, verification_expires_at, expires_at, qualification_score
     FROM leads WHERE email = ? LIMIT 1`,
    [email],
  );
  const lead = rows[0];
  if (!lead) {
    // Legacy/manual outreach_history flow without a lead snapshot: cannot
    // preflight against a cached verification record, so do not send.
    return { ok: false, outcome: "missing_lead", reason: "Lead record not found for pre-send verification." };
  }
  if (lead.status !== "active") {
    return { ok: false, outcome: "lead_inactive", reason: `Lead status is ${lead.status}.` };
  }
  if (!['valid', 'unconfirmed'].includes(lead.email_status)) {
    return { ok: false, outcome: "email_not_sendable", reason: `Lead email status is ${lead.email_status}.` };
  }
  const result = await reverifyLead(lead, { deps: options.deps, now: options.now });
  if (result.outcome === "fresh" || result.outcome === "verified") return { ok: true, outcome: result.outcome };
  return { ok: false, outcome: result.outcome, reason: result.reason ?? `Re-verification returned ${result.status}.` };
}
