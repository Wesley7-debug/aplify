import { dbTarget, getAllSettings, nowIso, parseJson, query, run } from "@/lib/db";
import {
  dayKey,
  getAutomationState,
  getDailySendAllowance,
  getSendingSafetyMetrics,
  type DailySendAllowance,
  type SendingSafetyMetrics,
} from "@/lib/automation";
import type { CampaignRow, TemplateRow } from "@/lib/campaigns";
import { getGmailPublicStatus, getGmailSyncStatus } from "@/lib/gmail";
import { enqueueJob, type JobRow } from "@/lib/worker";
import { getSuppressions } from "@/lib/suppressions";
import { getAiCampaignsDashboard, type AiCampaignsDashboard } from "@/lib/ai-campaigns";
import {
  bulkDiscoveryStats,
  getActiveBulkRun,
  getBulkDiscoveryRuns,
  type BulkDiscoveryRunRow,
} from "@/lib/discovery/bulk";
import { getProspectProgress, getSchedulerState } from "@/lib/autonomy";
import { listNotifications, unreadNotificationCount, type NotificationRow } from "@/lib/notifications";
import { getSenderHealth } from "@/lib/deliverability";

/**
 * Daily workflow enqueueing and the dashboard aggregation used by /admin.
 */

export async function ensureDailyWorkflow(
  day = dayKey(),
  source = "cron",
): Promise<{ job: JobRow; created: boolean }> {
  return enqueueJob({
    type: "daily_workflow",
    dedupeKey: `daily:${day}:workflow`,
    payload: { day, source },
    priority: 1,
    maxAttempts: 2,
  });
}

export interface CronRunRow {
  id: number;
  day: string;
  triggered_by: string | null;
  status: string;
  summary: string | null;
  started_at: string;
  finished_at: string | null;
}

export async function recordCronRun(
  day: string,
  triggeredBy: string,
  status: string,
  summary: Record<string, unknown>,
): Promise<void> {
  const now = nowIso();
  const text = JSON.stringify(summary);
  const existing = await query<{ id: number }>(
    "SELECT id FROM cron_runs WHERE day = ? AND triggered_by = ? ORDER BY id DESC LIMIT 1",
    [day, triggeredBy],
  );
  const first = existing[0];
  if (first) {
    await run("UPDATE cron_runs SET status = ?, summary = ?, finished_at = ? WHERE id = ?", [
      status,
      text,
      now,
      first.id,
    ]);
    return;
  }
  await run(
    "INSERT INTO cron_runs (day, triggered_by, status, summary, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)",
    [day, triggeredBy, status, text, now, now],
  );
}

export function parseSummaryJson(value: string | null): unknown {
  return parseJson<unknown>(value, null);
}

export interface DashboardData {
  generatedAt: string;
  database: { kind: string; label: string };
  automation: Awaited<ReturnType<typeof getAutomationState>> & {
    allowance: DailySendAllowance;
    safety: SendingSafetyMetrics;
  };
  gmail: Awaited<ReturnType<typeof getGmailPublicStatus>> & {
    sync: Awaited<ReturnType<typeof getGmailSyncStatus>>;
  };
  counts: {
    businesses: { total: number; active: number; archived: number; noWebsite: number; hasWebsite: number; unverified: number };
    queue: { pending: number; qualified: number; rejected: number; total: number };
    leads: {
      active: number;
      expired: number;
      total: number;
      byStatus: Record<string, number>;
      byEmailStatus: Record<string, number>;
      byOutreachStatus: Record<string, number>;
    };
    outreach: {
      queued: number;
      sent: number;
      replied: number;
      bounced: number;
      unsubscribed: number;
      failedPermanent: number;
      total: number;
      repliesByClassification: Record<string, number>;
    };
    messages: { queued: number; retry: number; sending: number; sent: number; skipped: number; failedPermanent: number; total: number };
    suppressions: number;
  };
  prospects: Awaited<ReturnType<typeof getProspectProgress>>;
  scheduler: Awaited<ReturnType<typeof getSchedulerState>>;
  deliverability: Awaited<ReturnType<typeof getSenderHealth>>;
  notifications: NotificationRow[];
  unreadNotifications: number;
  jobSummary: { pending: number; running: number; paused: number; cancelled: number; completed: number; failed: number };
  jobs: JobRow[];
  discovery: {
    totalDiscovered: number;
    byCountry: Array<{ country: string; businesses: number; leads: number }>;
    byIndustry: Array<{ tradeKey: string; businesses: number }>;
    runs: BulkDiscoveryRunRow[];
    activeRun: BulkDiscoveryRunRow | null;
    lastSuccessfulDiscovery: JobRow | null;
    lastSuccessfulVerification: JobRow | null;
    lastSuccessfulWebsiteQualification: JobRow | null;
  };
  aiCampaigns: AiCampaignsDashboard;
  jobEvents: Array<{
    id: number;
    job_id: string | null;
    level: string;
    message: string;
    data: string | null;
    created_at: string;
    job_type: string | null;
  }>;
  cronRuns: CronRunRow[];
  settings: Record<string, string>;
  templates: TemplateRow[];
  campaigns: Array<CampaignRow & { counts: Record<string, number>; sentToday: number; templateName: string | null }>;
  leads: Array<{
    id: string;
    business_id: string;
    email: string;
    email_source: string | null;
    confidence: string;
    verification_method: string | null;
    status: string;
    qualified_at: string;
    expires_at: string;
    email_status: string;
    qualification_score: number;
    verification_provider: string | null;
    verification_outcome: string | null;
    verified_at: string | null;
    verification_expires_at: string | null;
    outreach_status: string;
    reply_classification: string | null;
    source_url: string | null;
    notes: string | null;
    assigned_campaign_id: string | null;
    business_name: string;
    category: string | null;
    trade_key: string | null;
    city: string | null;
    region: string | null;
    country: string | null;
    website: string | null;
    website_status: string;
    website_evidence: string | null;
  }>;
  queue: Array<{
    id: number;
    email: string;
    business_id: string;
    stage1_status: string;
    stage1_result: string | null;
    stage2_status: string;
    stage2_result: string | null;
    final_status: string;
    email_status: string;
    verification_provider: string | null;
    verification_outcome: string | null;
    rejection_reason: string | null;
    attempts: number;
    stage2_attempts: number;
    next_attempt_at: string | null;
    last_error: string | null;
    created_at: string;
    updated_at: string;
    business_name: string;
    city: string | null;
    country: string | null;
    website_status: string;
    website_evidence: string | null;
  }>;
  recentRejections: Array<{
    id: number;
    business_id: string | null;
    business_name: string | null;
    stage: number | null;
    reason: string;
    detail: string | null;
    created_at: string;
  }>;
  outreachHistory: Array<{
    id: number;
    email: string;
    business_key: string;
    business_id: string | null;
    campaign_id: string | null;
    status: string;
    reply_classification: string | null;
    reply_excerpt: string | null;
    subject: string | null;
    error: string | null;
    sent_at: string | null;
    replied_at: string | null;
    bounced_at: string | null;
    created_at: string;
    business_name: string | null;
  }>;
  outreachMessages: Array<{
    id: string;
    campaign_id: string;
    email: string;
    subject: string;
    status: string;
    attempts: number;
    max_attempts: number;
    scheduled_at: string;
    next_attempt_at: string | null;
    sent_at: string | null;
    error: string | null;
    created_at: string;
  }>;
  suppressions: Awaited<ReturnType<typeof getSuppressions>>;
}

function countMap(rows: Array<{ status?: string | null; final_status?: string | null; n: number }>, key: "status" | "final_status"): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    const name = key === "status" ? row.status : row.final_status;
    if (name) result[name] = Number(row.n ?? 0);
  }
  return result;
}

export async function getDashboardData(): Promise<DashboardData> {
  const now = nowIso();
  const todayStart = `${dayKey()}T00:00:00.000Z`;

  const [
    businessCounts,
    queueCounts,
    leadCounts,
    historyCounts,
    messageCounts,
    suppressionCount,
    jobCounts,
    jobs,
    lastSuccessfulDiscoveryRows,
    lastSuccessfulVerificationRows,
    lastSuccessfulWebsiteRows,
    jobEvents,
    cronRuns,
    templates,
    campaignRows,
    campaignMessageCounts,
    campaignSentToday,
    leads,
    queueRows,
    recentRejections,
    outreachHistory,
    outreachMessages,
    suppressions,
    settings,
    aiCampaigns,
    discoveryStats,
    discoveryRuns,
    activeBulkRun,
    automationState,
    allowance,
    safety,
    gmailStatus,
    gmailSync,
    leadStatusCounts,
    leadEmailStatusCounts,
    leadOutreachStatusCounts,
    replyClassificationCounts,
    prospects,
    scheduler,
    deliverability,
    notifications,
    unreadNotifications,
  ] = await Promise.all([
    query<{ total: number; active: number; archived: number; no_website: number; has_website: number; unverified: number }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived,
              SUM(CASE WHEN archived_at IS NULL AND website_status = 'no_website' THEN 1 ELSE 0 END) AS no_website,
              SUM(CASE WHEN archived_at IS NULL AND website_status = 'has_website' THEN 1 ELSE 0 END) AS has_website,
              SUM(CASE WHEN archived_at IS NULL AND website_status = 'unverified' THEN 1 ELSE 0 END) AS unverified
       FROM businesses`,
    ),
    query<{ final_status: string; n: number }>(
      "SELECT final_status, COUNT(*) AS n FROM email_verification_queue GROUP BY final_status",
    ),
    query<{ total: number; active: number; expired: number }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'active' AND expires_at > ? THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END) AS expired
       FROM leads`,
      [now, now],
    ),
    query<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM outreach_history GROUP BY status"),
    query<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM outreach_messages GROUP BY status"),
    query<{ n: number }>("SELECT COUNT(*) AS n FROM suppressions"),
    query<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status"),
    query<JobRow>("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 40"),
    query<JobRow>(
      "SELECT * FROM jobs WHERE type = 'discovery' AND status = 'completed' ORDER BY finished_at DESC, updated_at DESC LIMIT 1",
    ),
    query<JobRow>(
      "SELECT * FROM jobs WHERE type = 'verification' AND status = 'completed' ORDER BY finished_at DESC, updated_at DESC LIMIT 1",
    ),
    query<JobRow>(
      "SELECT * FROM jobs WHERE type = 'website_qualification' AND status = 'completed' ORDER BY finished_at DESC, updated_at DESC LIMIT 1",
    ),
    query<{
      id: number;
      job_id: string | null;
      level: string;
      message: string;
      data: string | null;
      created_at: string;
      job_type: string | null;
    }>(
      `SELECT e.id, e.job_id, e.level, e.message, e.data, e.created_at, j.type AS job_type
       FROM job_events e LEFT JOIN jobs j ON j.id = e.job_id
       ORDER BY e.id DESC LIMIT 80`,
    ),
    query<CronRunRow>("SELECT * FROM cron_runs ORDER BY started_at DESC LIMIT 15"),
    query<TemplateRow>("SELECT * FROM email_templates ORDER BY created_at ASC"),
    query<CampaignRow>("SELECT * FROM campaigns ORDER BY created_at ASC"),
    query<{ campaign_id: string; status: string; n: number }>(
      "SELECT campaign_id, status, COUNT(*) AS n FROM outreach_messages GROUP BY campaign_id, status",
    ),
    query<{ campaign_id: string; n: number }>(
      `SELECT campaign_id, COUNT(*) AS n FROM outreach_history
       WHERE campaign_id IS NOT NULL AND sent_at IS NOT NULL AND sent_at >= ?
       GROUP BY campaign_id`,
      [todayStart],
    ),
    query<DashboardData["leads"][number]>(
      `SELECT l.id, l.business_id, l.email, l.email_source, l.confidence, l.verification_method,
              l.status, l.qualified_at, l.expires_at,
              COALESCE(NULLIF(l.email_status, ''), 'unknown') AS email_status,
              l.qualification_score, l.verification_provider, l.verification_outcome,
              l.verified_at, l.verification_expires_at,
              COALESCE(NULLIF(l.outreach_status, ''), 'not_contacted') AS outreach_status,
              l.reply_classification, l.source_url, l.research_notes AS notes, l.assigned_campaign_id,
              COALESCE(NULLIF(l.business_name, ''), b.name, '') AS business_name,
              COALESCE(l.category, b.category) AS category,
              COALESCE(l.trade_key, b.trade_key) AS trade_key,
              COALESCE(l.city, b.city) AS city,
              COALESCE(l.region, b.region) AS region,
              COALESCE(l.country, b.country) AS country,
              l.website, l.website_status, l.website_evidence
       FROM leads l LEFT JOIN businesses b ON b.id = l.business_id
       ORDER BY l.qualified_at DESC LIMIT 150`,
    ),
    query<DashboardData["queue"][number]>(
      `SELECT q.id, q.email, q.business_id, q.stage1_status, q.stage1_result, q.stage2_status,
              q.stage2_result, q.final_status,
              COALESCE(NULLIF(q.email_status, ''), 'pending') AS email_status,
              q.verification_provider, q.verification_outcome,
              q.rejection_reason, q.attempts, q.stage2_attempts,
              q.next_attempt_at, q.last_error, q.created_at, q.updated_at,
              COALESCE(b.name, '') AS business_name, b.city, b.country,
              COALESCE(b.website_status, 'unverified') AS website_status, b.website_evidence
       FROM email_verification_queue q LEFT JOIN businesses b ON b.id = q.business_id
       WHERE q.final_status = 'pending'
       ORDER BY q.id DESC LIMIT 150`,
    ),
    query<DashboardData["recentRejections"][number]>(
      `SELECT id, business_id, business_name, stage, reason, detail, created_at
       FROM verification_rejections ORDER BY id DESC LIMIT 100`,
    ),
    query<DashboardData["outreachHistory"][number]>(
      `SELECT h.id, h.email, h.business_key, h.business_id, h.campaign_id, h.status,
              h.reply_classification, h.reply_excerpt, h.subject,
              h.error, h.sent_at, h.replied_at, h.bounced_at, h.created_at,
              COALESCE(NULLIF(h.business_name, ''), b.name) AS business_name
       FROM outreach_history h LEFT JOIN businesses b ON b.id = h.business_id
       ORDER BY h.updated_at DESC, h.id DESC LIMIT 150`,
    ),
    query<DashboardData["outreachMessages"][number]>(
      `SELECT id, campaign_id, email, subject, status, attempts, max_attempts, scheduled_at,
              next_attempt_at, sent_at, error, created_at
       FROM outreach_messages ORDER BY created_at DESC LIMIT 80`,
    ),
    getSuppressions(150),
    getAllSettings(),
    getAiCampaignsDashboard(dayKey()),
    bulkDiscoveryStats(),
    getBulkDiscoveryRuns(25),
    getActiveBulkRun(),
    getAutomationState(),
    getDailySendAllowance(),
    getSendingSafetyMetrics(30),
    getGmailPublicStatus(),
    getGmailSyncStatus(),
    query<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM leads GROUP BY status"),
    query<{ email_status: string; n: number }>(
      "SELECT COALESCE(NULLIF(email_status, ''), 'unknown') AS email_status, COUNT(*) AS n FROM leads GROUP BY email_status",
    ),
    query<{ outreach_status: string; n: number }>(
      "SELECT COALESCE(NULLIF(outreach_status, ''), 'not_contacted') AS outreach_status, COUNT(*) AS n FROM leads GROUP BY outreach_status",
    ),
    query<{ classification: string; n: number }>(
      `SELECT COALESCE(NULLIF(reply_classification, ''), 'other') AS classification, COUNT(*) AS n
       FROM outreach_history WHERE replied_at IS NOT NULL GROUP BY reply_classification`,
    ),
    getProspectProgress(),
    getSchedulerState(),
    getSenderHealth(),
    listNotifications(30),
    unreadNotificationCount(),
  ]);

  const leadStatusByKey = countMap(leadStatusCounts, "status");
  const leadEmailByKey: Record<string, number> = {};
  for (const row of leadEmailStatusCounts) leadEmailByKey[row.email_status || "unknown"] = Number(row.n ?? 0);
  const leadOutreachByKey: Record<string, number> = {};
  for (const row of leadOutreachStatusCounts) {
    leadOutreachByKey[row.outreach_status || "not_contacted"] = Number(row.n ?? 0);
  }
  const repliesByClassification: Record<string, number> = {};
  for (const row of replyClassificationCounts) {
    repliesByClassification[row.classification || "other"] = Number(row.n ?? 0);
  }

  const templateNames = new Map(templates.map((template) => [template.id, template.name]));
  const campaignStatusCounts = new Map<string, Record<string, number>>();
  for (const row of campaignMessageCounts) {
    const bucket = campaignStatusCounts.get(row.campaign_id) ?? {};
    bucket[row.status] = Number(row.n ?? 0);
    campaignStatusCounts.set(row.campaign_id, bucket);
  }
  const sentTodayByCampaign = new Map(campaignSentToday.map((row) => [row.campaign_id, Number(row.n ?? 0)]));

  const queueByStatus = countMap(queueCounts, "final_status");
  const historyByStatus = countMap(historyCounts, "status");
  const messagesByStatus = countMap(messageCounts, "status");
  const jobsByStatus = countMap(jobCounts, "status");
  const businessRow = businessCounts[0];
  const leadRow = leadCounts[0];

  return {
    generatedAt: now,
    database: dbTarget(),
    automation: { ...automationState, allowance, safety },
    gmail: { ...gmailStatus, sync: gmailSync },
    counts: {
      businesses: {
        total: Number(businessRow?.total ?? 0),
        active: Number(businessRow?.active ?? 0),
        archived: Number(businessRow?.archived ?? 0),
        noWebsite: Number(businessRow?.no_website ?? 0),
        hasWebsite: Number(businessRow?.has_website ?? 0),
        unverified: Number(businessRow?.unverified ?? 0),
      },
      queue: {
        pending: Number(queueByStatus.pending ?? 0),
        qualified: Number(settings.verification_qualified_total ?? 0),
        rejected: Number(settings.verification_rejected_total ?? 0),
        total:
          Number(queueByStatus.pending ?? 0) +
          Number(settings.verification_qualified_total ?? 0) +
          Number(settings.verification_rejected_total ?? 0),
      },
      leads: {
        active: Number(leadRow?.active ?? 0),
        expired: Number(leadRow?.expired ?? 0),
        total: Number(leadRow?.total ?? 0),
        byStatus: leadStatusByKey,
        byEmailStatus: leadEmailByKey,
        byOutreachStatus: leadOutreachByKey,
      },
      outreach: {
        queued: Number(historyByStatus.queued ?? 0),
        sent: Number(historyByStatus.sent ?? 0),
        replied: Number(historyByStatus.replied ?? 0),
        bounced: Number(historyByStatus.bounced ?? 0),
        unsubscribed: Number(historyByStatus.unsubscribed ?? 0),
        failedPermanent: Number(historyByStatus.failed_permanent ?? 0),
        total: Object.values(historyByStatus).reduce((a, b) => a + b, 0),
        repliesByClassification,
      },
      messages: {
        queued: Number(messagesByStatus.queued ?? 0),
        retry: Number(messagesByStatus.retry ?? 0),
        sending: Number(messagesByStatus.sending ?? 0),
        sent: Number(messagesByStatus.sent ?? 0),
        skipped: Number(messagesByStatus.skipped ?? 0),
        failedPermanent: Number(messagesByStatus.failed_permanent ?? 0),
        total: Object.values(messagesByStatus).reduce((a, b) => a + b, 0),
      },
      suppressions: Number(suppressionCount[0]?.n ?? 0),
    },
    prospects,
    scheduler,
    deliverability,
    notifications,
    unreadNotifications,
    jobSummary: {
      pending: Number(jobsByStatus.pending ?? 0),
      running: Number(jobsByStatus.running ?? 0),
      paused: Number(jobsByStatus.paused ?? 0),
      cancelled: Number(jobsByStatus.cancelled ?? 0),
      completed: Number(jobsByStatus.completed ?? 0),
      failed: Number(jobsByStatus.failed ?? 0),
    },
    jobs,
    discovery: {
      totalDiscovered: discoveryStats.totalDiscovered,
      byCountry: discoveryStats.byCountry,
      byIndustry: discoveryStats.byIndustry,
      runs: discoveryRuns,
      activeRun: activeBulkRun,
      lastSuccessfulDiscovery: lastSuccessfulDiscoveryRows[0] ?? null,
      lastSuccessfulVerification: lastSuccessfulVerificationRows[0] ?? null,
      lastSuccessfulWebsiteQualification: lastSuccessfulWebsiteRows[0] ?? null,
    },
    aiCampaigns,
    jobEvents,
    cronRuns,
    settings,
    templates,
    campaigns: campaignRows.map((campaign) => ({
      ...campaign,
      counts: campaignStatusCounts.get(campaign.id) ?? {},
      sentToday: sentTodayByCampaign.get(campaign.id) ?? 0,
      templateName: campaign.template_id ? templateNames.get(campaign.template_id) ?? null : null,
    })),
    leads,
    queue: queueRows,
    recentRejections,
    outreachHistory,
    outreachMessages,
    suppressions,
  };
}
