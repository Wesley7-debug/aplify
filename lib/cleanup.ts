import { getNumberSetting, query, run } from "@/lib/db";
import { recordSystemEvent } from "@/lib/automation";

/**
 * Retention cleanup.
 *
 * Owner/contact/temporary data is kept for a limited window (20 days by
 * default). After that:
 *  - expired leads and staging-queue rows are deleted,
 *  - temporary outreach message bodies are deleted,
 *  - old staging businesses (unresolved candidates) are deleted,
 *  - old verification rejection summaries and operational logs are pruned.
 *
 * Qualified leads keep their own snapshot, so staging businesses are not needed
 * after resolution. Permanent duplicate-prevention and opt-out records
 * (`suppressions` and `outreach_history`) are NEVER deleted here.
 */

export interface CleanupSummary {
  retentionDays: number;
  cutoff: string;
  leadsDeleted: number;
  queueDeleted: number;
  messagesDeleted: number;
  businessesDeleted: number;
  rejectionsDeleted: number;
  jobEventsDeleted: number;
  cronRunsDeleted: number;
  oldJobsDeleted: number;
}

export interface CleanupOptions {
  now?: Date;
  retentionDays?: number;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
}

export async function runCleanup(options: CleanupOptions = {}): Promise<CleanupSummary> {
  const now = options.now ?? new Date();
  const nowText = now.toISOString();
  const retentionDays = Math.max(
    1,
    Math.min(90, Math.round(options.retentionDays ?? (await getNumberSetting("retention_days", 20)))),
  );
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const logsCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const cronCutoff = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();

  // Leads: remove expired or older than retention, but remember who was
  // contacted because outreach_history / suppressions are permanent.
  const leadsDeleted = await run(
    "DELETE FROM leads WHERE expires_at <= ? OR qualified_at < ?",
    [nowText, cutoff],
  );

  // Staging queue is temporary contact data.
  const queueDeleted = await run(
    "DELETE FROM email_verification_queue WHERE created_at < ?",
    [cutoff],
  );

  // Generated message bodies are temporary; the minimal outreach_history row
  // and suppression records remain.
  const messagesDeleted = await run(
    "DELETE FROM outreach_messages WHERE created_at < ?",
    [cutoff],
  );

  // Remove old unresolved staging businesses. Qualified leads already hold
  // their own minimal snapshot and do not depend on this staging table.
  const businessesDeleted = await run(
    `DELETE FROM businesses
     WHERE discovered_at < ?
       AND NOT EXISTS (
         SELECT 1 FROM email_verification_queue q WHERE q.business_id = businesses.id
       )`,
    [cutoff],
  );
  const rejectionsDeleted = await run(
    "DELETE FROM verification_rejections WHERE created_at < ?",
    [cronCutoff],
  );

  const jobEventsDeleted = await run(
    "DELETE FROM job_events WHERE created_at < ? AND job_id IS NOT NULL",
    [logsCutoff],
  );
  const cronRunsDeleted = await run("DELETE FROM cron_runs WHERE started_at < ?", [cronCutoff]);
  const oldJobsDeleted = await run(
    "DELETE FROM jobs WHERE status IN ('completed', 'failed', 'cancelled') AND finished_at IS NOT NULL AND finished_at < ?",
    [logsCutoff],
  );

  const summary: CleanupSummary = {
    retentionDays,
    cutoff,
    leadsDeleted,
    queueDeleted,
    messagesDeleted,
    businessesDeleted,
    rejectionsDeleted,
    jobEventsDeleted,
    cronRunsDeleted,
    oldJobsDeleted,
  };

  options.log?.("info", `Retention cleanup removed data older than ${retentionDays} days`, { ...summary });
  await recordSystemEvent("info", `Retention cleanup completed (${retentionDays}-day window)`, { ...summary });
  return summary;
}

/** Small helper used by the dashboard/tests to show what retention will keep. */
export async function retentionSnapshot(): Promise<{
  suppressions: number;
  outreachHistory: number;
  leads: number;
  queue: number;
}> {
  const [suppressions, history, leads, queue] = await Promise.all([
    query<{ n: number }>("SELECT COUNT(*) AS n FROM suppressions"),
    query<{ n: number }>("SELECT COUNT(*) AS n FROM outreach_history"),
    query<{ n: number }>("SELECT COUNT(*) AS n FROM leads"),
    query<{ n: number }>("SELECT COUNT(*) AS n FROM email_verification_queue"),
  ]);
  return {
    suppressions: Number(suppressions[0]?.n ?? 0),
    outreachHistory: Number(history[0]?.n ?? 0),
    leads: Number(leads[0]?.n ?? 0),
    queue: Number(queue[0]?.n ?? 0),
  };
}
