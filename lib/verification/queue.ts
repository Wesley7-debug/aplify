import { randomUUID } from "node:crypto";
import {
  batch,
  getNumberSetting,
  incrementSetting,
  nowIso,
  query,
  run,
  type DbValue,
  type Statement,
} from "@/lib/db";
import { stage1Verify, stage2Verify, type StageResult, type VerificationDeps } from "@/lib/verification/stages";
import { isRoleAddress } from "@/lib/osm/email";
import {
  getProspectProgress,
  getQualificationMinScore,
  getQualificationMode,
  getVerificationExpiryDays,
  updateProspectMilestone,
} from "@/lib/autonomy";
import { notify } from "@/lib/notifications";
import {
  runExternalVerificationProvider,
  statusFromSmtpOutcome,
  statusFromStageReason,
  type EmailVerificationStatus,
} from "@/lib/verification/provider";

/**
 * Persistent two-stage verification worker.
 *
 * Rows live in email_verification_queue until Stage 1 AND Stage 2 both pass.
 * Only then, and only if the business is confirmed to have no official website
 * and the address is not suppressed/already contacted, is a row inserted into
 * the qualified `leads` table.
 */

export interface QueueRow {
  id: number;
  business_id: string;
  email: string;
  email_domain: string;
  source: string | null;
  source_url: string | null;
  stage1_status: string;
  stage1_result: string | null;
  stage2_status: string;
  stage2_result: string | null;
  final_status: string;
  email_status: string;
  verification_provider: string | null;
  verification_outcome: string | null;
  verified_at: string | null;
  rejection_reason: string | null;
  attempts: number;
  stage2_attempts: number;
  next_attempt_at: string | null;
  locked_by: string | null;
  locked_until: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProcessQueueOptions {
  workerId: string;
  deadline?: number;
  concurrency?: number;
  maxRows?: number;
  deps?: VerificationDeps;
  onProgress?: (progress: {
    processed: number;
    qualified: number;
    rejected: number;
    retried: number;
    skipped: number;
    remaining: number;
  }) => void;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
}

export interface ProcessQueueSummary {
  processed: number;
  qualified: number;
  rejected: number;
  retried: number;
  skipped: number;
  remaining: number;
}

const LEASE_MS = 5 * 60 * 1000;

function backoffMs(attempt: number): number {
  return Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.max(0, attempt - 1));
}

async function claimRows(limit: number, workerId: string): Promise<QueueRow[]> {
  const now = nowIso();
  const candidates = await query<QueueRow>(
    `SELECT * FROM email_verification_queue
     WHERE final_status = 'pending'
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       AND (locked_until IS NULL OR locked_until < ?)
     ORDER BY priority DESC, id ASC
     LIMIT ?`,
    [now, now, limit],
  );
  const claimed: QueueRow[] = [];
  const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
  for (const row of candidates) {
    const changed = await run(
      `UPDATE email_verification_queue
       SET locked_by = ?, locked_until = ?, updated_at = ?
       WHERE id = ? AND final_status = 'pending'
         AND (locked_until IS NULL OR locked_until < ?)`,
      [workerId, leaseUntil, now, row.id, now],
    );
    if (changed > 0) claimed.push({ ...row, locked_by: workerId, locked_until: leaseUntil });
  }
  return claimed;
}

async function release(rowId: number, patch: {
  stage1_status?: string;
  stage1_result?: string | null;
  stage1_at?: string | null;
  stage2_status?: string;
  stage2_result?: string | null;
  stage2_at?: string | null;
  final_status?: string;
  email_status?: string;
  verification_provider?: string | null;
  verification_outcome?: string | null;
  verified_at?: string | null;
  rejection_reason?: string | null;
  attempts?: number;
  stage2_attempts?: number;
  next_attempt_at?: string | null;
  last_error?: string | null;
}): Promise<void> {
  const sets: string[] = ["locked_by = NULL", "locked_until = NULL", "updated_at = ?"];
  const args: DbValue[] = [nowIso()];
  const columns: Array<[keyof typeof patch, string]> = [
    ["stage1_status", "stage1_status"],
    ["stage1_result", "stage1_result"],
    ["stage1_at", "stage1_at"],
    ["stage2_status", "stage2_status"],
    ["stage2_result", "stage2_result"],
    ["stage2_at", "stage2_at"],
    ["final_status", "final_status"],
    ["email_status", "email_status"],
    ["verification_provider", "verification_provider"],
    ["verification_outcome", "verification_outcome"],
    ["verified_at", "verified_at"],
    ["rejection_reason", "rejection_reason"],
    ["attempts", "attempts"],
    ["stage2_attempts", "stage2_attempts"],
    ["next_attempt_at", "next_attempt_at"],
    ["last_error", "last_error"],
  ];
  for (const [key, column] of columns) {
    if (patch[key] === undefined) continue;
    sets.push(`${column} = ?`);
    args.push((patch[key] ?? null) as DbValue);
  }
  args.push(rowId);
  await run(`UPDATE email_verification_queue SET ${sets.join(", ")} WHERE id = ?`, args);
}

function summarizeStage(result: StageResult): string {
  return JSON.stringify({
    passed: result.passed,
    retryable: result.retryable,
    reason: result.reason,
    checks: result.checks,
  });
}

interface BusinessRow {
  id: string;
  business_key: string;
  name: string;
  category: string | null;
  trade_key: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  source: string | null;
  source_url: string | null;
  website: string | null;
  website_status: string;
  website_evidence: string | null;
  enrichment_status: string;
  archived_at: string | null;
}

async function purgeBusinessIfResolved(businessId: string): Promise<void> {
  await run(
    `DELETE FROM businesses
     WHERE id = ?
       AND NOT EXISTS (
         SELECT 1 FROM email_verification_queue
         WHERE business_id = ? AND final_status = 'pending'
       )`,
    [businessId, businessId],
  );
}

/**
 * Rejections are removed from the staging queue and from the staging
 * businesses table. Only a minimal record without the email address is kept
 * for dashboard reporting; rejected/risky addresses are never exposed as leads.
 */
async function reject(
  row: QueueRow,
  stage: 1 | 2,
  result: StageResult | null,
  reason: string,
  meta: {
    emailStatus?: EmailVerificationStatus | string;
    provider?: string | null;
    outcome?: string | null;
    checkedAt?: string | null;
  } = {},
): Promise<"rejected"> {
  const now = nowIso();
  const businessRows = await query<{ name: string }>(
    "SELECT name FROM businesses WHERE id = ? LIMIT 1",
    [row.business_id],
  );
  const businessName = businessRows[0]?.name ?? null;
  await batch([
    {
      sql: `INSERT INTO verification_rejections
        (business_id, business_name, stage, reason, detail, email_status, verification_provider, verification_outcome, checked_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        row.business_id,
        businessName,
        stage,
        reason,
        result?.reason ?? reason,
        meta.emailStatus ?? row.email_status ?? "unknown",
        meta.provider ?? row.verification_provider ?? "builtin",
        meta.outcome ?? row.verification_outcome ?? reason,
        meta.checkedAt ?? now,
        now,
      ],
    },
    {
      sql: "DELETE FROM email_verification_queue WHERE id = ?",
      args: [row.id],
    },
  ]);
  await incrementSetting("verification_rejected_total", 1);
  await purgeBusinessIfResolved(row.business_id);
  return "rejected";
}

async function processRow(
  row: QueueRow,
  options: ProcessQueueOptions,
): Promise<{ outcome: "qualified" | "rejected" | "retried" | "skipped"; reason?: string }> {
  const businessRows = await query<BusinessRow>(
    `SELECT id, business_key, name, category, trade_key, city, region, country,
            source, source_url, website, website_status, website_evidence, enrichment_status, archived_at
     FROM businesses WHERE id = ? LIMIT 1`,
    [row.business_id],
  );
  const business = businessRows[0];
  if (!business || business.archived_at) {
    await reject(row, 1, null, "business_missing_or_archived");
    return { outcome: "rejected", reason: "business_missing_or_archived" };
  }
  const mode = await getQualificationMode();
  if (business.website && business.website_status === "unverified") {
    // Wait for the website qualification job to decide whether this is an official site.
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    await release(row.id, { next_attempt_at: retryAt });
    return { outcome: "skipped", reason: "awaiting_website_qualification" };
  }
  if (business.website_status === "has_website" && mode === "no_website") {
    await reject(row, 1, null, "business_has_official_website");
    return { outcome: "rejected", reason: "business_has_official_website" };
  }
  if (
    mode === "any_legitimate" &&
    business.website_status === "has_website" &&
    business.enrichment_status === "pending"
  ) {
    // Let the contact-page research job inspect the official website first so
    // discovered addresses compete with any listing email.
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    await release(row.id, { next_attempt_at: retryAt });
    return { outcome: "skipped", reason: "awaiting_website_enrichment" };
  }

  const maxAttempts = Math.max(1, await getNumberSetting("verification_max_attempts", 3));
  const deps = options.deps ?? {};
  const now = nowIso();

  let stage1Passed = row.stage1_status === "passed";
  let stage1Result: StageResult | null = null;
  if (row.stage1_status === "pending") {
    stage1Result = await stage1Verify(row.email, deps);
    if (stage1Result.passed) {
      stage1Passed = true;
      await release(row.id, {
        stage1_status: "passed",
        stage1_result: summarizeStage(stage1Result),
        stage1_at: now,
        attempts: row.attempts + 1,
        email_status: "pending",
        last_error: null,
      });
      row.stage1_status = "passed";
      row.stage1_result = summarizeStage(stage1Result);
      row.attempts += 1;
    } else if (stage1Result.retryable && row.attempts + 1 < maxAttempts) {
      const attempts = row.attempts + 1;
      await release(row.id, {
        attempts,
        stage1_result: summarizeStage(stage1Result),
        stage1_at: now,
        email_status: "pending",
        next_attempt_at: new Date(Date.now() + backoffMs(attempts)).toISOString(),
        last_error: stage1Result.reason,
      });
      return { outcome: "retried", reason: stage1Result.reason ?? "stage1_retry" };
    } else {
      const emailStatus = statusFromStageReason(stage1Result.reason);
      await reject(row, 1, stage1Result, stage1Result.reason ?? "stage1_failed", {
        emailStatus,
        provider: "builtin",
        outcome: "stage1_failed",
        checkedAt: now,
      });
      return { outcome: "rejected", reason: stage1Result.reason ?? "stage1_failed" };
    }
  }
  if (!stage1Passed) {
    await reject(row, 1, null, "stage1_failed");
    return { outcome: "rejected", reason: "stage1_failed" };
  }

  if (row.stage2_status === "pending") {
    const stage2Attempts = row.stage2_attempts + 1;
    const now2 = nowIso();
    let providerName = "builtin";
    let outcome = "unknown";
    let method = "dns_mx+smtp_rcpt";
    let stage2Result: StageResult;
    let emailStatus: EmailVerificationStatus = "unknown";

    const external = await runExternalVerificationProvider(row.email);
    if (external) {
      providerName = external.provider;
      outcome = external.outcome;
      emailStatus = external.status;
      method = `dns_mx+provider:${external.provider}`;
      stage2Result =
        external.status === "valid"
          ? {
              passed: true,
              retryable: false,
              reason: null,
              checks: { provider: external.provider, outcome: external.outcome, result: external.detail },
            }
          : {
              passed: false,
              retryable: external.retryable,
              reason:
                external.status === "provider_error"
                  ? `Verification provider error (${external.outcome}).`
                  : `Verification provider returned ${external.status} (${external.outcome}).`,
              checks: { provider: external.provider, outcome: external.outcome, result: external.detail },
            };
    } else {
      stage2Result = await stage2Verify(row.email, deps);
      const smtp = stage2Result.checks.smtp as { outcome?: string } | undefined;
      const smtpOutcome = smtp?.outcome;
      outcome = smtpOutcome ?? (stage2Result.passed ? "accepted" : "failed");
      emailStatus = statusFromSmtpOutcome(smtpOutcome, stage2Result.passed, stage2Result.retryable);
      if (!stage2Result.passed && /domain\/mx recheck failed/i.test(stage2Result.reason ?? "")) {
        emailStatus = "invalid";
      }
    }

    // Stage 1 already confirmed syntax and MX. Keep the row when Stage 2
    // cannot prove a mailbox, and reserve `valid` for explicit inbox proof.
    const sendStatus: "valid" | "unconfirmed" = stage2Result.passed ? "valid" : "unconfirmed";
    if (stage2Result.passed || emailStatus !== "invalid") {
      // Final qualification checks before inserting into the qualified leads table.
      // Re-check website status because website qualification may have finished
      // while this row was being processed concurrently.
      const currentBusiness = await query<{
        id: string;
        name: string;
        website_status: string;
        archived_at: string | null;
      }>(
        "SELECT id, name, website_status, archived_at FROM businesses WHERE id = ? LIMIT 1",
        [row.business_id],
      );
      if (!currentBusiness[0] || currentBusiness[0].archived_at) {
        await reject(row, 2, stage2Result, "business_missing_or_archived", { emailStatus, provider: providerName, outcome, checkedAt: now2 });
        return { outcome: "rejected", reason: "business_missing_or_archived" };
      }
      const currentMode = await getQualificationMode();
      if (currentMode === "no_website" && currentBusiness[0].website_status !== "no_website") {
        await reject(row, 2, stage2Result, "business_has_official_website", { emailStatus, provider: providerName, outcome, checkedAt: now2 });
        return { outcome: "rejected", reason: "business_has_official_website" };
      }
      if (!["no_website", "has_website"].includes(currentBusiness[0].website_status)) {
        await reject(row, 2, stage2Result, "business_website_unverified", { emailStatus, provider: providerName, outcome, checkedAt: now2 });
        return { outcome: "rejected", reason: "business_website_unverified" };
      }
      const suppression = await query<{ email: string }>("SELECT email FROM suppressions WHERE email = ? LIMIT 1", [row.email]);
      if (suppression.length > 0) {
        await reject(row, 2, stage2Result, "email_is_suppressed", { emailStatus, provider: providerName, outcome, checkedAt: now2 });
        return { outcome: "rejected", reason: "email_is_suppressed" };
      }
      const existingLead = await query<{ id: string }>(
        "SELECT id FROM leads WHERE email = ? OR business_id = ? LIMIT 1",
        [row.email, row.business_id],
      );
      if (existingLead.length > 0) {
        await reject(row, 2, stage2Result, "duplicate_lead", { emailStatus, provider: providerName, outcome, checkedAt: now2 });
        return { outcome: "rejected", reason: "duplicate_lead" };
      }
      const history = await query<{ id: number }>(
        "SELECT id FROM outreach_history WHERE email = ? OR business_key = ? LIMIT 1",
        [row.email, business.business_key],
      );
      if (history.length > 0) {
        await reject(row, 2, stage2Result, "already_contacted_or_suppressed", { emailStatus, provider: providerName, outcome, checkedAt: now2 });
        return { outcome: "rejected", reason: "already_contacted_or_suppressed" };
      }

      const isRole = isRoleAddress(row.email);
      const score =
        55 +
        (business.category || business.trade_key ? 10 : 0) +
        (business.city ? 10 : 0) +
        (business.country ? 10 : 0) +
        (business.source_url ? 5 : 0) +
        (business.website_status === "has_website" || business.website_evidence ? 5 : 0) +
        (isRole ? 0 : 5);
      const minScore = Math.max(
        Math.round(await getNumberSetting("verification_min_score", 0)),
        await getQualificationMinScore(),
      );
      if (score < minScore) {
        await reject(row, 2, stage2Result, "qualification_score_below_threshold", {
          emailStatus: sendStatus,
          provider: providerName,
          outcome,
          checkedAt: now2,
        });
        return { outcome: "rejected", reason: "qualification_score_below_threshold" };
      }

      const qualifiedAt = nowIso();
      const expiryDays = await getVerificationExpiryDays();
      const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000).toISOString();
      const leadId = `lead_${randomUUID()}`;
      const statements: Statement[] = [
        {
          sql: `INSERT OR IGNORE INTO leads (
            id, business_id, business_key, email, email_source, email_is_role, email_domain,
            verification_method, confidence, stage1_summary, stage2_summary,
            business_name, category, trade_key, city, region, country, source, source_url,
            website, website_status, website_evidence,
            email_status, qualification_score, verification_provider, verified_at, verification_expires_at,
            status, qualified_at, expires_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'active', ?,?,?,?)`,
          args: [
            leadId,
            business.id,
            business.business_key,
            row.email,
            row.source,
            isRole ? 1 : 0,
            row.email_domain,
            method,
            sendStatus === "valid" ? "high" : "medium",
            row.stage1_result,
            summarizeStage(stage2Result),
            business.name,
            business.category,
            business.trade_key,
            business.city,
            business.region,
            business.country,
            business.source,
            business.source_url,
            business.website,
            business.website_status,
            business.website_evidence,
            sendStatus,
            score,
            providerName,
            sendStatus === "valid" ? qualifiedAt : null,
            expiresAt,
            qualifiedAt,
            expiresAt,
            qualifiedAt,
            qualifiedAt,
          ],
        },
        {
          sql: "DELETE FROM email_verification_queue WHERE id = ?",
          args: [row.id],
        },
      ];
      await batch(statements);
      const inserted = await query<{ id: string }>(
        "SELECT id FROM leads WHERE business_id = ? AND email = ? LIMIT 1",
        [business.id, row.email],
      );
      if (inserted.length === 0) {
        // Another verification row won the unique email/business race.
        await batch([
          {
            sql: `INSERT INTO verification_rejections
              (business_id, business_name, stage, reason, detail, email_status, verification_provider, verification_outcome, checked_at, created_at)
              VALUES (?, ?, 2, 'duplicate_lead', ?, 'valid', ?, ?, ?, ?)`,
            args: [business.id, business.name, stage2Result.reason ?? "duplicate_lead", providerName, outcome, now2, nowIso()],
          },
        ]);
        await incrementSetting("verification_rejected_total", 1);
        await purgeBusinessIfResolved(business.id);
        return { outcome: "rejected", reason: "duplicate_lead" };
      }
      await incrementSetting("verification_qualified_total", 1);
      await purgeBusinessIfResolved(business.id);
      const milestone = await updateProspectMilestone();
      if (milestone.newlyReached) {
        const progress = await getProspectProgress();
        await notify({
          type: "milestone",
          title: `${progress.target.toLocaleString()} qualified prospects reached`,
          message: `The database now contains ${progress.qualified.toLocaleString()} qualified, verified, deduplicated prospects. Discovery continues to find replacements and additional prospects.`,
          dedupeKey: `milestone:${progress.target}`,
          data: { target: progress.target, qualified: progress.qualified },
        });
      }
      return { outcome: "qualified" };
    }

    if (stage2Result.retryable && stage2Attempts < maxAttempts) {
      const retryEmailStatus = emailStatus === "unknown" && !external ? "pending" : emailStatus;
      await release(row.id, {
        stage2_attempts: stage2Attempts,
        stage2_result: summarizeStage(stage2Result),
        stage2_at: now2,
        email_status: retryEmailStatus,
        verification_provider: providerName,
        verification_outcome: outcome,
        next_attempt_at: new Date(Date.now() + backoffMs(stage2Attempts)).toISOString(),
        last_error: stage2Result.reason,
      });
      return { outcome: "retried", reason: stage2Result.reason ?? "stage2_retry" };
    }
    const rejectReason =
      providerName !== "builtin" && emailStatus === "provider_error"
        ? "provider_error"
        : providerName !== "builtin"
          ? `verification_${emailStatus}`
          : stage2Result.reason ?? "stage2_failed";
    await reject(row, 2, stage2Result, rejectReason, {
      emailStatus,
      provider: providerName,
      outcome,
      checkedAt: now2,
    });
    return { outcome: "rejected", reason: rejectReason };
  }

  return { outcome: "skipped", reason: "already_processed" };
}

export async function processVerificationQueue(options: ProcessQueueOptions): Promise<ProcessQueueSummary> {
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? (await getNumberSetting("verification_concurrency", 4)), 16),
  );
  const deadline = options.deadline ?? Date.now() + 60_000;
  const maxRows = options.maxRows ?? Number.POSITIVE_INFINITY;
  const summary: ProcessQueueSummary = {
    processed: 0,
    qualified: 0,
    rejected: 0,
    retried: 0,
    skipped: 0,
    remaining: 0,
  };
  const self = `verify-${options.workerId}-${randomUUID().slice(0, 8)}`;

  while (Date.now() < deadline && summary.processed < maxRows) {
    const rows = await claimRows(Math.min(concurrency, maxRows - summary.processed), self);
    if (rows.length === 0) break;
    const results = await Promise.all(
      rows.map(async (row) => {
        try {
          return await processRow(row, options);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await release(row.id, {
            last_error: message,
            next_attempt_at: new Date(Date.now() + 60_000).toISOString(),
          }).catch(() => undefined);
          return { outcome: "retried" as const, reason: message };
        }
      }),
    );
    for (const result of results) {
      summary.processed += 1;
      if (result.outcome === "qualified") summary.qualified += 1;
      else if (result.outcome === "rejected") summary.rejected += 1;
      else if (result.outcome === "retried") summary.retried += 1;
      else summary.skipped += 1;
    }
    options.onProgress?.({ ...summary, remaining: 0 });
    options.log?.("info", "Verification batch checkpoint", { ...summary });
    if (rows.length < concurrency) break;
  }

  const remainingRows = await query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM email_verification_queue WHERE final_status = 'pending'",
  );
  summary.remaining = Number(remainingRows[0]?.n ?? 0);
  options.onProgress?.({ ...summary, remaining: summary.remaining });
  return summary;
}
