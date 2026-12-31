import { batch, incrementSetting, nowIso, query, type Statement } from "@/lib/db";
import { normalizeEmailAddress, validateEmailSyntax } from "@/lib/verification/validate";
import { recordSystemEvent } from "@/lib/automation";

export type SuppressionReason =
  | "unsubscribe"
  | "manual"
  | "complaint"
  | "hard_bounce"
  | "permanent_send_failure"
  | "invalid_email";

export interface SuppressInput {
  email: string;
  reason: SuppressionReason;
  businessKey?: string | null;
  source?: string;
  note?: string | null;
  /** Mark queued/sent history as unsubscribed and remove active leads. */
  optOut?: boolean;
}

export interface SuppressResult {
  email: string;
  reason: SuppressionReason;
  created: boolean;
}

/**
 * Insert or refresh a permanent suppression. An existing `unsubscribe`
 * suppression is never downgraded to a softer reason, and suppressions are
 * never deleted by retention cleanup.
 */
export async function suppressEmail(input: SuppressInput): Promise<SuppressResult> {
  const syntax = validateEmailSyntax(input.email);
  if (!syntax.valid) throw new Error(syntax.reason ?? "Invalid email address.");
  const email = syntax.normalized;
  const now = nowIso();
  const businessKey = input.businessKey?.trim() || null;
  const note = input.note?.trim().slice(0, 300) || null;
  const existing = await query<{ email: string }>("SELECT email FROM suppressions WHERE email = ? LIMIT 1", [email]);

  const statements: Statement[] = [
    {
      sql: `INSERT INTO suppressions (email, reason, business_key, source, note, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(email) DO UPDATE SET
              reason = CASE
                WHEN suppressions.reason = 'unsubscribe' THEN 'unsubscribe'
                ELSE excluded.reason
              END,
              business_key = COALESCE(excluded.business_key, suppressions.business_key),
              source = COALESCE(excluded.source, suppressions.source),
              note = COALESCE(excluded.note, suppressions.note),
              updated_at = excluded.updated_at`,
      args: [email, input.reason, businessKey, input.source ?? "system", note, now, now],
    },
  ];

  let pendingQueueRowsRejected = 0;
  if (input.optOut || input.reason === "unsubscribe") {
    const pendingRows = await query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM email_verification_queue WHERE email = ? AND final_status = 'pending'",
      [email],
    );
    pendingQueueRowsRejected = Number(pendingRows[0]?.n ?? 0);
    statements.push({
      sql: `INSERT INTO verification_rejections
        (business_id, business_name, stage, reason, detail, created_at)
        SELECT q.business_id, COALESCE(b.name, ''), NULL, 'unsubscribed', ?, ?
        FROM email_verification_queue q
        LEFT JOIN businesses b ON b.id = q.business_id
        WHERE q.email = ? AND q.final_status = 'pending'`,
      args: ["Recipient opted out", now, email],
    });
    statements.push({
      sql: `UPDATE outreach_history
            SET status = 'unsubscribed', updated_at = ?
            WHERE email = ? AND status IN ('queued', 'sent', 'replied')`,
      args: [now, email],
    });
    statements.push({
      sql: `UPDATE outreach_messages
            SET status = 'skipped', error = 'recipient unsubscribed or suppressed', updated_at = ?
            WHERE email = ? AND status IN ('queued', 'retry', 'sending')`,
      args: [now, email],
    });
    statements.push({
      sql: "DELETE FROM leads WHERE email = ?",
      args: [email],
    });
    // Remove rejected staging rows and the staging business when no other
    // pending address remains for it. Rejected addresses never stay in queue.
    statements.push({
      sql: `DELETE FROM businesses
            WHERE id IN (
              SELECT business_id FROM email_verification_queue
              WHERE email = ? AND final_status = 'pending'
            )
            AND NOT EXISTS (
              SELECT 1 FROM email_verification_queue q
              WHERE q.business_id = businesses.id AND q.final_status = 'pending' AND q.email <> ?
            )`,
      args: [email, email],
    });
    statements.push({
      sql: "DELETE FROM email_verification_queue WHERE email = ? AND final_status = 'pending'",
      args: [email],
    });
  } else if (input.reason === "complaint" || input.reason === "manual") {
    statements.push({
      sql: "DELETE FROM leads WHERE email = ?",
      args: [email],
    });
    statements.push({
      sql: `UPDATE outreach_messages
            SET status = 'skipped', error = 'recipient suppressed', updated_at = ?
            WHERE email = ? AND status IN ('queued', 'retry')`,
      args: [now, email],
    });
  } else if (input.reason === "invalid_email") {
    // Keep the invalid lead row for audit/status reporting, but stop all
    // queued outreach and reject any staging rows with the same address.
    statements.push({
      sql: `UPDATE outreach_messages
            SET status = 'skipped', error = 'recipient email failed verification', updated_at = ?
            WHERE email = ? AND status IN ('queued', 'retry')`,
      args: [now, email],
    });
    statements.push({
      sql: "DELETE FROM email_verification_queue WHERE email = ? AND final_status = 'pending'",
      args: [email],
    });
  }

  await batch(statements);
  if (pendingQueueRowsRejected > 0) {
    await incrementSetting("verification_rejected_total", pendingQueueRowsRejected);
  }
  if (existing.length === 0) {
    await recordSystemEvent("warn", `Suppression added (${input.reason})`, {
      email,
      reason: input.reason,
      source: input.source ?? "system",
    });
  }
  return { email, reason: input.reason, created: existing.length === 0 };
}

export async function getSuppressions(limit = 100): Promise<
  Array<{
    email: string;
    reason: string;
    business_key: string | null;
    source: string | null;
    note: string | null;
    created_at: string;
    updated_at: string;
  }>
> {
  return query(
    `SELECT email, reason, business_key, source, note, created_at, updated_at
     FROM suppressions ORDER BY updated_at DESC LIMIT ?`,
    [Math.max(1, Math.min(limit, 500))],
  );
}

export function isEmailSuppressed(email: string): Promise<boolean> {
  const normalized = normalizeEmailAddress(email);
  return query<{ email: string }>("SELECT email FROM suppressions WHERE email = ? LIMIT 1", [normalized]).then(
    (rows) => rows.length > 0,
  );
}

/** Apply an opt-out from the signed unsubscribe link or Gmail complaint handling. */
export async function applyUnsubscribe(email: string, businessKey: string, source = "unsubscribe_link"): Promise<SuppressResult> {
  return suppressEmail({
    email,
    reason: "unsubscribe",
    businessKey,
    source,
    note: "Recipient opted out; suppression is permanent and never expires.",
    optOut: true,
  });
}

export async function countSuppressions(): Promise<number> {
  const rows = await query<{ n: number }>("SELECT COUNT(*) AS n FROM suppressions");
  return Number(rows[0]?.n ?? 0);
}
