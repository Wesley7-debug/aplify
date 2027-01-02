import { randomUUID } from "node:crypto";
import { batch, query, run, type DbValue } from "@/lib/db";
import { isRoleAddress } from "@/lib/osm/email";
import { runExternalVerificationProvider, type EmailVerificationStatus } from "@/lib/verification/provider";
import { getQualificationMode } from "@/lib/autonomy";
import { stage1Verify } from "@/lib/verification/stages";

/**
 * Provider-backed screening for already-discovered queue rows.
 *
 * Stage 1 must confirm syntax and MX. Provider-confirmed inboxes are valid;
 * source-backed addresses without inbox proof are saved as unconfirmed and
 * may enter the conservative outreach queue.
 *
 * Free providers may only validate syntax/MX. Those rows are stored as
 * `unconfirmed` and remain eligible for conservative outreach.
 */

export interface ScreenPendingOptions {
  limit?: number;
  delayMs?: number;
  deadline?: number;
  now?: Date;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  shouldStop?: () => boolean;
}

export interface ScreenPendingSummary {
  processed: number;
  screened: number;
  valid: number;
  invalid: number;
  risky: number;
  catchAll: number;
  unknown: number;
  providerErrors: number;
  skippedDuplicates: number;
  stopped: boolean;
  remaining: number;
}

interface ScreenQueueRow {
  queue_id: number;
  business_id: string;
  email: string;
  email_domain: string;
  queue_source: string | null;
  queue_source_url: string | null;
  business_key: string;
  business_name: string;
  category: string | null;
  trade_key: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  business_source: string | null;
  business_source_url: string | null;
  website: string | null;
  website_status: string;
  website_evidence: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function screenPendingWithProvider(options: ScreenPendingOptions = {}): Promise<ScreenPendingSummary> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 5000));
  const delayMs = Math.max(0, Math.min(options.delayMs ?? 6500, 60_000));
  const now = options.now ?? new Date();
  const nowText = now.toISOString();
  const summary: ScreenPendingSummary = {
    processed: 0,
    screened: 0,
    valid: 0,
    invalid: 0,
    risky: 0,
    catchAll: 0,
    unknown: 0,
    providerErrors: 0,
    skippedDuplicates: 0,
    stopped: false,
    remaining: 0,
  };

  const mode = await getQualificationMode();
  const websiteClause =
    mode === "any_legitimate"
      ? "b.website_status IN ('no_website', 'has_website')"
      : "b.website_status = 'no_website'";

  const rows = await query<ScreenQueueRow>(
    `SELECT q.id AS queue_id, q.business_id, q.email, q.email_domain,
            q.source AS queue_source, q.source_url AS queue_source_url,
            b.business_key, b.name AS business_name, b.category, b.trade_key,
            b.city, b.region, b.country, b.source AS business_source,
            b.source_url AS business_source_url, b.website, b.website_status,
            b.website_evidence
     FROM email_verification_queue q
     JOIN businesses b ON b.id = q.business_id
     WHERE q.final_status = 'pending'
       AND b.archived_at IS NULL
       AND (q.source_url IS NOT NULL OR b.source_url IS NOT NULL)
       AND ${websiteClause}
     ORDER BY q.priority DESC, q.created_at ASC
     LIMIT ?`,
    [limit],
  );

  let consecutiveProviderErrors = 0;

  for (const row of rows) {
    if (options.shouldStop?.() || (options.deadline !== undefined && Date.now() >= options.deadline)) {
      summary.stopped = true;
      break;
    }
    summary.processed += 1;

    const existing = await query<{ id: string; status: string; email_status: string }>(
      "SELECT id, status, email_status FROM leads WHERE email = ? OR business_id = ? LIMIT 1",
      [row.email, row.business_id],
    );
    if (existing[0]) {
      summary.skippedDuplicates += 1;
      await run("DELETE FROM email_verification_queue WHERE id = ?", [row.queue_id]);
      continue;
    }

    const suppressed = await query<{ email: string }>("SELECT email FROM suppressions WHERE email = ? LIMIT 1", [row.email]);
    if (suppressed[0]) {
      summary.skippedDuplicates += 1;
      await run("DELETE FROM email_verification_queue WHERE id = ?", [row.queue_id]);
      continue;
    }

    const stage1 = await stage1Verify(row.email);
    if (!stage1.passed) {
      if (stage1.retryable) {
        summary.providerErrors += 1;
        options.log?.("warn", `DNS/MX check deferred for ${row.email}: ${stage1.reason ?? "temporary failure"}`);
        continue;
      }
      summary.invalid += 1;
      await run(
        `INSERT INTO verification_rejections
          (business_id, business_name, stage, reason, detail, email_status, verification_provider, verification_outcome, checked_at, created_at)
         VALUES (?, ?, 1, ?, ?, 'invalid', 'builtin', 'stage1_failed', ?, ?)`,
        [row.business_id, row.business_name, stage1.reason ?? "Stage 1 failed", JSON.stringify(stage1.checks), nowText, nowText],
      );
      await run("DELETE FROM email_verification_queue WHERE id = ?", [row.queue_id]);
      continue;
    }

    const result = await runExternalVerificationProvider(row.email);
    if (!result) {
      throw new Error("External verification provider is not configured. Set EMAIL_VERIFICATION_PROVIDER and credentials.");
    }

    if (result.status === "provider_error") {
      summary.providerErrors += 1;
      consecutiveProviderErrors += 1;
      options.log?.("warn", `Provider error for ${row.email}: ${result.outcome}`, result.detail);
      const httpStatus = Number((result.detail as { httpStatus?: number }).httpStatus ?? 0);
      if (httpStatus === 401 || httpStatus === 403 || consecutiveProviderErrors >= 3) {
        summary.stopped = true;
        options.log?.("error", "Stopping screening because the provider rejected the key, quota, or repeated requests.");
        break;
      }
      if (delayMs > 0) await sleep(Math.min(60_000, delayMs * 4));
      continue;
    }
    consecutiveProviderErrors = 0;

    const providerStatus: EmailVerificationStatus = result.status;
    const status: EmailVerificationStatus =
      providerStatus === "valid" || providerStatus === "invalid" ? providerStatus : "unconfirmed";
    const providerScore = Number((result.detail as { score?: number }).score ?? 0);
    const score = Math.max(0, Math.min(100, Number.isFinite(providerScore) && providerScore > 0 ? providerScore : 55));
    const expiryDays = 30;
    const expiresAt = new Date(now.getTime() + expiryDays * 86_400_000).toISOString();
    const leadId = `lead_screen_${randomUUID()}`;
    const sourceUrl = row.queue_source_url ?? row.business_source_url ?? null;
    const source = row.queue_source ?? row.business_source ?? "provider_screen";
    const isRole = isRoleAddress(row.email);
    const confidence = status === "valid" ? "high" : status === "unconfirmed" ? "medium" : "low";
    const leadStatus = status === "invalid" ? "screened" : "active";

    const args: DbValue[] = [
      leadId,
      row.business_id,
      row.business_key,
      row.email,
      source,
      isRole ? 1 : 0,
      row.email_domain,
      `provider:${result.provider}`,
      confidence,
      JSON.stringify({ passed: true, checks: stage1.checks }),
      JSON.stringify({ providerStatus, outcome: result.outcome, detail: result.detail }).slice(0, 4000),
      row.business_name,
      row.category,
      row.trade_key,
      row.city,
      row.region,
      row.country,
      source,
      sourceUrl,
      row.website,
      row.website_status,
      row.website_evidence,
      status,
      score,
      result.provider,
      status === "valid" ? nowText : null,
      expiresAt,
      leadStatus,
      nowText,
      expiresAt,
      nowText,
      nowText,
    ];

    await run(
      `INSERT OR IGNORE INTO leads (
        id, business_id, business_key, email, email_source, email_is_role, email_domain,
        verification_method, confidence, stage1_summary, stage2_summary,
        business_name, category, trade_key, city, region, country, source, source_url,
        website, website_status, website_evidence,
        email_status, qualification_score, verification_provider, verified_at, verification_expires_at,
        status, qualified_at, expires_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ?, ?,?,?,?)`,
      args,
    );
    await run("DELETE FROM email_verification_queue WHERE id = ?", [row.queue_id]);

    summary.screened += 1;
    if (status === "valid") summary.valid += 1;
    else if (status === "invalid") summary.invalid += 1;
    else if (providerStatus === "risky") summary.risky += 1;
    else if (providerStatus === "catch_all") summary.catchAll += 1;
    else summary.unknown += 1;

    options.log?.("info", `Screened ${row.email}: ${status} (${result.provider}/${result.outcome})`);
    if (delayMs > 0 && summary.processed < rows.length) await sleep(delayMs);
  }

  const remainingRows = await query<{ n: number }>("SELECT COUNT(*) AS n FROM email_verification_queue WHERE final_status = 'pending'");
  summary.remaining = Number(remainingRows[0]?.n ?? 0);
  return summary;
}

/** Promote legacy EasyEmailAPI MX-verified rows into the sendable unconfirmed pool. */
export async function promoteMxVerifiedScreenedLeads(limit = 5000): Promise<number> {
  const rows = await query<{ id: string; stage2_summary: string | null }>(
    `SELECT id, stage2_summary FROM leads
     WHERE status = 'screened' AND email_status = 'risky'
       AND verification_provider = 'easyemailapi'
       AND email_source IS NOT NULL AND source_url IS NOT NULL
     ORDER BY created_at ASC LIMIT ?`,
    [Math.max(1, Math.min(10_000, limit))],
  );
  const eligibleIds: string[] = [];
  for (const row of rows) {
    let detail: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.stage2_summary ?? "{}") as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const yes = (value: unknown) => value === true || value === 1 || value === "true";
    const noOrMissing = (value: unknown) => value === undefined || value === null || value === false || value === 0 || value === "false";
    if (!yes(detail.valid) || !yes(detail.valid_mx) || !noOrMissing(detail.disposable) || !noOrMissing(detail.catch_all)) continue;
    eligibleIds.push(row.id);
  }
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const updatedAt = new Date().toISOString();
  for (let offset = 0; offset < eligibleIds.length; offset += 200) {
    await batch(
      eligibleIds.slice(offset, offset + 200).map((id) => ({
        sql: `UPDATE leads SET status = 'active', email_status = 'unconfirmed', confidence = 'medium', verified_at = NULL,
               verification_expires_at = ?, expires_at = ?, updated_at = ?
             WHERE id = ? AND status = 'screened' AND email_status = 'risky'`,
        args: [expiresAt, expiresAt, updatedAt, id],
      })),
    );
  }
  return eligibleIds.length;
}
