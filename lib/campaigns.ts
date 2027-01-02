import { randomUUID } from "node:crypto";
import {
  batch,
  getNumberSetting,
  getSetting,
  nowIso,
  query,
  run,
  type Statement,
} from "@/lib/db";
import {
  applySendingSafety,
  getDailySendAllowance,
  isAutomationPaused,
  pauseAutomation,
  recordSystemEvent,
  startOfUtcDay,
} from "@/lib/automation";
import {
  findGmailMessageByRfcId,
  getGmailAccount,
  GmailError,
  sendGmailMessage,
  syncGmailActivity,
} from "@/lib/gmail";
import { createUnsubscribeToken, unsubscribeUrl } from "@/lib/unsubscribe";
import { matchAudience, tradeKeyForAudience, tradeKeyForFilters } from "@/lib/osm/tags";
import { relatedTradeKeys } from "@/lib/osm/tags";
import type { DbValue } from "@/lib/db";
import { isSendingEnabled } from "@/lib/autonomy";
import { isSendingBlockedByDeliverability } from "@/lib/deliverability";
import { notify } from "@/lib/notifications";
import { ensureLeadFreshForSend } from "@/lib/verification/reverify";

export interface TemplateRow {
  id: string;
  name: string;
  subject: string;
  body: string;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface CampaignRow {
  id: string;
  name: string;
  description: string | null;
  status: string;
  template_id: string | null;
  daily_limit: number | null;
  created_at: string;
  updated_at: string;
  kind?: string;
  target_country?: string | null;
  target_city?: string | null;
  target_industry?: string | null;
  generation_day?: string | null;
  generation_key?: string | null;
  ai_provider?: string | null;
  ai_model?: string | null;
  generation_source?: string | null;
  generation_warning?: string | null;
  approved_at?: string | null;
  approved_by?: string | null;
  qualification_mode?: string | null;
}

export interface CampaignTargetLike {
  kind?: string | null;
  target_country?: string | null;
  target_city?: string | null;
  target_industry?: string | null;
  qualification_mode?: string | null;
}

function campaignWebsiteClause(campaign: CampaignTargetLike): string {
  return campaign.qualification_mode === "any_legitimate"
    ? "AND l.website_status IN ('no_website', 'has_website')"
    : "AND l.website_status = 'no_website'";
}

function campaignLeadFilter(campaign: CampaignTargetLike): { clauses: string; args: DbValue[] } {
  if (campaign.kind !== "ai") return { clauses: "", args: [] };
  const clauses: string[] = [];
  const args: DbValue[] = [];
  const country = (campaign.target_country ?? "").trim();
  if (country) {
    clauses.push("AND lower(coalesce(l.country, b.country, '')) = lower(?)");
    args.push(country);
  }
  const city = (campaign.target_city ?? "").trim();
  if (city) {
    clauses.push("AND lower(coalesce(l.city, b.city, '')) = lower(?)");
    args.push(city);
  }
  const industry = (campaign.target_industry ?? "").trim();
  if (industry) {
    const match = matchAudience(industry);
    const keys = new Set<string>([tradeKeyForAudience(industry)]);
    for (const related of relatedTradeKeys(match)) keys.add(related);
    if (match.filters.length > 0) {
      for (const filter of match.filters) keys.add(tradeKeyForFilters([filter]));
    }
    const keyList = [...keys].filter(Boolean);
    if (keyList.length > 0) {
      clauses.push(
        `AND (coalesce(l.trade_key, b.trade_key, '') IN (${keyList.map(() => "?").join(", ")})
          OR lower(coalesce(l.category, b.category, '')) LIKE lower(?))`,
      );
      args.push(...keyList, `%${industry}%`);
    } else {
      clauses.push("AND lower(coalesce(l.category, b.category, '')) LIKE lower(?)");
      args.push(`%${industry}%`);
    }
  }
  return { clauses: clauses.join("\n         "), args };
}

export async function findEligibleLeadsForCampaign(
  campaign: CampaignTargetLike,
  limit: number,
  now = nowIso(),
): Promise<EligibleLead[]> {
  const filter = campaignLeadFilter(campaign);
  const bounded = Math.max(1, Math.min(Math.floor(limit), 500));
  return query<EligibleLead>(
    `SELECT l.id AS lead_id, l.business_id, l.business_key, l.email, l.email_source,
            COALESCE(NULLIF(l.business_name, ''), b.name, '') AS business_name,
            COALESCE(l.category, b.category) AS category,
            COALESCE(l.trade_key, b.trade_key) AS trade_key,
            COALESCE(l.city, b.city) AS city,
            COALESCE(l.region, b.region) AS region,
            COALESCE(l.country, b.country) AS country,
            COALESCE(l.source, b.source) AS source,
            l.website, l.website_status, l.qualification_score
     FROM leads l
     LEFT JOIN businesses b ON b.id = l.business_id
     WHERE l.status = 'active'
       AND l.email_status IN ('valid', 'unconfirmed')
       AND l.expires_at > ?
       AND COALESCE(l.verification_expires_at, l.expires_at) > ?
       ${campaignWebsiteClause(campaign)}
       ${filter.clauses}
       AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = l.email)
       AND NOT EXISTS (SELECT 1 FROM outreach_history h WHERE h.email = l.email OR h.business_key = l.business_key)
       AND NOT EXISTS (SELECT 1 FROM outreach_messages m WHERE m.email = l.email OR m.business_key = l.business_key)
     ORDER BY l.qualified_at ASC, l.id ASC
     LIMIT ?`,
    [now, now, ...filter.args, bounded],
  );
}

export async function countEligibleLeadsForTarget(
  campaign: CampaignTargetLike,
  now = nowIso(),
): Promise<number> {
  const filter = campaignLeadFilter(campaign);
  const rows = await query<{ n: number }>(
    `SELECT COUNT(*) AS n
     FROM leads l
     LEFT JOIN businesses b ON b.id = l.business_id
     WHERE l.status = 'active'
       AND l.email_status IN ('valid', 'unconfirmed')
       AND l.expires_at > ?
       AND COALESCE(l.verification_expires_at, l.expires_at) > ?
       ${campaignWebsiteClause(campaign)}
       ${filter.clauses}
       AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = l.email)
       AND NOT EXISTS (SELECT 1 FROM outreach_history h WHERE h.email = l.email OR h.business_key = l.business_key)
       AND NOT EXISTS (SELECT 1 FROM outreach_messages m WHERE m.email = l.email OR m.business_key = l.business_key)`,
    [now, now, ...filter.args],
  );
  return Number(rows[0]?.n ?? 0);
}

export interface EligibleLead {
  lead_id: string;
  business_id: string;
  business_key: string;
  email: string;
  email_source: string | null;
  business_name: string;
  category: string | null;
  trade_key: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  source: string | null;
  website?: string | null;
  website_status?: string | null;
  qualification_score?: number | null;
}

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
    const value = vars[key];
    return value !== undefined ? value : "";
  });
}

function leadVars(lead: EligibleLead, unsubscribeLink: string, senderName: string): Record<string, string> {
  return {
    business_name: lead.business_name,
    category: lead.category ?? "local business",
    trade: lead.trade_key ?? lead.category ?? "local business",
    city: lead.city ?? lead.region ?? "",
    region: lead.region ?? "",
    country: lead.country ?? "",
    email: lead.email,
    source: lead.source ?? "",
    sender_name: senderName,
    unsubscribe_url: unsubscribeLink,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function generateCampaignMessages(options: {
  campaignId?: string;
  limit?: number;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}): Promise<{ generated: number; skipped: number; campaigns: number; reason?: string }> {
  const campaigns = await query<CampaignRow>(
    options.campaignId
      ? "SELECT * FROM campaigns WHERE id = ? AND status = 'active'"
      : "SELECT * FROM campaigns WHERE status = 'active' ORDER BY CASE WHEN kind = 'ai' THEN 0 ELSE 1 END, created_at ASC",
    options.campaignId ? [options.campaignId] : [],
  );
  if (campaigns.length === 0) return { generated: 0, skipped: 0, campaigns: 0, reason: "No active campaigns." };

  const targetPerCampaign = Math.max(1, options.limit ?? (await getNumberSetting("campaign_daily_queue_target", 60)));
  const senderName = (await getSetting("sender_name", "")) || "Aplify";
  const allowance = await getDailySendAllowance();
  const capacity = Math.max(1, allowance.effectiveLimit);
  let generated = 0;
  let skipped = 0;
  const now = nowIso();

  for (const campaign of campaigns) {
    const templateRows = await query<TemplateRow>(
      campaign.template_id
        ? "SELECT * FROM email_templates WHERE id = ? AND active = 1 LIMIT 1"
        : "SELECT * FROM email_templates WHERE active = 1 ORDER BY created_at ASC LIMIT 1",
      campaign.template_id ? [campaign.template_id] : [],
    );
    const template = templateRows[0];
    if (!template) {
      options.log?.("warn", `Campaign ${campaign.name} has no active template.`);
      continue;
    }
    const backlogRows = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM outreach_messages
       WHERE campaign_id = ? AND status IN ('queued', 'retry', 'sending')`,
      [campaign.id],
    );
    const backlog = Number(backlogRows[0]?.n ?? 0);
    const toGenerate = Math.max(0, Math.min(targetPerCampaign - backlog, options.limit ? targetPerCampaign : targetPerCampaign));
    if (toGenerate === 0) continue;

    const filter = campaignLeadFilter(campaign);
    const leads = await query<EligibleLead>(
      `SELECT l.id AS lead_id, l.business_id, l.business_key, l.email, l.email_source,
              COALESCE(NULLIF(l.business_name, ''), b.name, '') AS business_name,
              COALESCE(l.category, b.category) AS category,
              COALESCE(l.trade_key, b.trade_key) AS trade_key,
              COALESCE(l.city, b.city) AS city,
              COALESCE(l.region, b.region) AS region,
              COALESCE(l.country, b.country) AS country,
              COALESCE(l.source, b.source) AS source,
              l.website, l.website_status, l.qualification_score
       FROM leads l
       LEFT JOIN businesses b ON b.id = l.business_id
       WHERE l.status = 'active'
         AND l.email_status IN ('valid', 'unconfirmed')
         AND l.expires_at > ?
         AND COALESCE(l.verification_expires_at, l.expires_at) > ?
         ${campaignWebsiteClause(campaign)}
         ${filter.clauses}
         AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.email = l.email)
         AND NOT EXISTS (SELECT 1 FROM outreach_history h WHERE h.email = l.email OR h.business_key = l.business_key)
         AND NOT EXISTS (SELECT 1 FROM outreach_messages m WHERE m.email = l.email OR m.business_key = l.business_key)
       ORDER BY l.qualified_at ASC, l.id ASC
       LIMIT ?`,
      [now, now, ...filter.args, toGenerate],
    );

    for (let index = 0; index < leads.length; index += 1) {
      const lead = leads[index];
      if (!lead) continue;
      let unsubLink: string;
      try {
        unsubLink = unsubscribeUrl(lead.email, lead.business_key);
      } catch {
        options.log?.("warn", "Cannot generate messages: UNSUBSCRIBE_SECRET/ADMIN_PASSWORD is not configured.");
        return { generated, skipped, campaigns: campaigns.length, reason: "Unsubscribe signing is not configured." };
      }
      const vars = leadVars(lead, unsubLink, senderName);
      const subject = renderTemplate(template.subject, vars).replace(/[\r\n]+/g, " ").trim();
      const body = renderTemplate(template.body, vars).trim();
      if (!subject || !body) {
        skipped += 1;
        continue;
      }
      const slot = allowance.sentToday + backlog + index;
      const dayOffset = Math.floor(slot / capacity);
      const scheduledAt = new Date(Date.now() + dayOffset * 24 * 60 * 60 * 1000).toISOString();
      const messageId = randomUUID();
      const rfcMessageId = `${randomUUID()}@aplify.outreach`;
      const statements: Statement[] = [
        {
          sql: `INSERT OR IGNORE INTO outreach_messages (
            id, campaign_id, lead_id, business_id, business_key, email, subject, body,
            status, attempts, max_attempts, scheduled_at, rfc_message_id, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?, 'queued', 0, 3, ?,?,?,?)`,
          args: [
            messageId,
            campaign.id,
            lead.lead_id,
            lead.business_id,
            lead.business_key,
            lead.email,
            subject,
            body,
            scheduledAt,
            rfcMessageId,
            now,
            now,
          ],
        },
        {
          sql: `INSERT OR IGNORE INTO outreach_history (
            email, business_key, business_name, business_id, campaign_id, message_id,
            status, subject, created_at, updated_at
          ) VALUES (?,?,?,?,?,?, 'queued', ?, ?, ?)`,
          args: [
            lead.email,
            lead.business_key,
            lead.business_name,
            lead.business_id,
            campaign.id,
            messageId,
            subject,
            now,
            now,
          ],
        },
        {
          sql: `UPDATE leads
                SET assigned_campaign_id = ?,
                    outreach_status = CASE WHEN outreach_status = 'not_contacted' THEN 'queued' ELSE outreach_status END,
                    updated_at = ?
                WHERE id = ?`,
          args: [campaign.id, now, lead.lead_id],
        },
      ];
      await batch(statements);
      generated += 1;
    }
    options.log?.("info", `Campaign ${campaign.name}: generated ${leads.length} queued message(s).`, {
      campaignId: campaign.id,
      backlog,
    });
  }
  if (generated > 0) {
    await recordSystemEvent("info", `Campaign generation queued ${generated} message(s)`, { generated });
  }
  return { generated, skipped, campaigns: campaigns.length };
}

async function markMessagePermanentFailure(messageId: string, email: string, businessKey: string, error: string, suppress: boolean) {
  const now = nowIso();
  const statements: Statement[] = [
    {
      sql: "UPDATE outreach_messages SET status = 'failed_permanent', error = ?, updated_at = ? WHERE id = ?",
      args: [error.slice(0, 500), now, messageId],
    },
    {
      sql: "UPDATE outreach_history SET status = 'failed_permanent', error = ?, updated_at = ? WHERE email = ? AND business_key = ?",
      args: [error.slice(0, 500), now, email, businessKey],
    },
  ];
  if (suppress) {
    statements.push({
      sql: `INSERT INTO suppressions (email, reason, business_key, source, note, created_at, updated_at)
            VALUES (?, 'permanent_send_failure', ?, 'gmail_send', ?, ?, ?)
            ON CONFLICT(email) DO NOTHING`,
      args: [email, businessKey, error.slice(0, 200), now, now],
    });
  }
  await batch(statements);
}

export interface SendSummary {
  sent: number;
  skipped: number;
  retried: number;
  failed: number;
  bounced: number;
  remainingToday: number;
  paused: boolean;
  reason?: string;
}

async function markRecipientBounce(messageId: string, email: string, businessKey: string, error: string) {
  const now = nowIso();
  await batch([
    {
      sql: "UPDATE outreach_messages SET status = 'failed_permanent', error = ?, updated_at = ? WHERE id = ?",
      args: [error.slice(0, 500), now, messageId],
    },
    {
      sql: `UPDATE outreach_history
            SET status = 'bounced', bounced_at = COALESCE(bounced_at, ?), error = ?, updated_at = ?
            WHERE email = ? AND business_key = ? AND status IN ('queued', 'sent', 'replied')`,
      args: [now, error.slice(0, 500), now, email, businessKey],
    },
    {
      sql: `INSERT INTO suppressions (email, reason, business_key, source, note, created_at, updated_at)
            VALUES (?, 'hard_bounce', ?, 'gmail_smtp', ?, ?, ?)
            ON CONFLICT(email) DO NOTHING`,
      args: [email, businessKey, error.slice(0, 200), now, now],
    },
    {
      sql: `UPDATE leads SET outreach_status = 'bounced', bounced_at = COALESCE(bounced_at, ?), updated_at = ? WHERE email = ?`,
      args: [now, now, email],
    },
  ]);
}

async function recoverStaleSending(log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void) {
  const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const stale = await query<{
    id: string;
    email: string;
    business_key: string;
    rfc_message_id: string;
    attempts: number;
    max_attempts: number;
  }>(
    `SELECT id, email, business_key, rfc_message_id, attempts, max_attempts
     FROM outreach_messages WHERE status = 'sending' AND updated_at < ? LIMIT 20`,
    [cutoff],
  );
  for (const message of stale) {
    try {
      const found = await findGmailMessageByRfcId(message.rfc_message_id);
      const now = nowIso();
      if (found) {
        await batch([
          {
            sql: "UPDATE outreach_messages SET status = 'sent', sent_at = COALESCE(sent_at, ?), gmail_message_id = ?, gmail_thread_id = ?, error = NULL, updated_at = ? WHERE id = ?",
            args: [now, found.id, found.threadId, now, message.id],
          },
          {
            sql: "UPDATE outreach_history SET status = 'sent', sent_at = COALESCE(sent_at, ?), gmail_message_id = ?, gmail_thread_id = ?, updated_at = ? WHERE email = ? AND business_key = ?",
            args: [now, found.id, found.threadId, now, message.email, message.business_key],
          },
        ]);
        log?.("warn", "Recovered message that was already sent (confirmed in Gmail Sent Mail)", {
          messageId: message.id,
          gmailId: found.id,
        });
      } else {
        // Could not confirm whether SMTP delivered before the interruption.
        // Never resend: a duplicate is worse than an unsent message.
        await markMessagePermanentFailure(
          message.id,
          message.email,
          message.business_key,
          "Send was interrupted and delivery could not be confirmed in Gmail Sent Mail; not retried to avoid a duplicate.",
          false,
        );
        log?.("warn", "Stale sending message left unconfirmed; marked permanent failure without retry", {
          messageId: message.id,
        });
      }
    } catch (error) {
      log?.("warn", "Could not verify stale sending message in Gmail; leaving for review", {
        messageId: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export async function sendDueMessages(options: {
  deadline?: number;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  sleepMs?: number;
} = {}): Promise<SendSummary> {
  const deadline = options.deadline ?? Date.now() + 60_000;
  const log = options.log;
  const pausedSummary = (reason: string, remainingToday = 0): SendSummary => ({
    sent: 0,
    skipped: 0,
    retried: 0,
    failed: 0,
    bounced: 0,
    remainingToday,
    paused: true,
    reason,
  });

  if (await isAutomationPaused()) {
    const allowance = await getDailySendAllowance();
    return pausedSummary((await getSetting("safety_hold_reason", "")) || "Automation is paused.", allowance.remainingToday);
  }
  if (!(await isSendingEnabled())) {
    const allowance = await getDailySendAllowance();
    return pausedSummary("Sending is disabled in automation settings.", allowance.remainingToday);
  }
  const deliverabilityHold = await isSendingBlockedByDeliverability();
  if (deliverabilityHold.blocked) {
    const allowance = await getDailySendAllowance();
    return pausedSummary(`Deliverability guard: ${deliverabilityHold.reason}`, allowance.remainingToday);
  }

  const account = await getGmailAccount();
  if (!account || account.status === "disconnected" || !account.app_password_enc || !account.email) {
    log?.("warn", "Skipping send job: Gmail is not connected.");
    const allowance = await getDailySendAllowance();
    return { ...pausedSummary("Gmail is not connected.", allowance.remainingToday), paused: false };
  }

  await recoverStaleSending(log);

  const allowance = await getDailySendAllowance();
  let remainingToday = allowance.remainingToday;
  const summary: SendSummary = {
    sent: 0,
    skipped: 0,
    retried: 0,
    failed: 0,
    bounced: 0,
    remainingToday,
    paused: false,
  };
  if (remainingToday <= 0) {
    log?.("info", "Daily sending allowance already used; nothing to send.", { effectiveLimit: allowance.effectiveLimit });
    return summary;
  }

  const hourlyLimit = Math.max(1, Math.round(await getNumberSetting("hourly_send_limit", 5)));
  const maxPerProspect = Math.max(1, Math.round(await getNumberSetting("max_emails_per_prospect", 1)));
  const nowDate = new Date();
  const hourStart = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate(), nowDate.getUTCHours()));
  const hourlyRows = await query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM outreach_history WHERE sent_at IS NOT NULL AND sent_at >= ?",
    [hourStart.toISOString()],
  );
  let hourlySent = Number(hourlyRows[0]?.n ?? 0);
  if (hourlySent >= hourlyLimit) {
    summary.reason = `Hourly sending limit reached (${hourlySent}/${hourlyLimit}).`;
    log?.("info", summary.reason);
    return summary;
  }

  const delaySetting = options.sleepMs ?? (await getNumberSetting("send_delay_ms", 2000));
  const delayMs = Math.max(0, Math.min(delaySetting, 60_000));
  const campaignSentCache = new Map<string, { sent: number; limit: number | null }>();

  async function campaignRemaining(campaignId: string): Promise<number> {
    const cached = campaignSentCache.get(campaignId);
    if (cached) return cached.limit === null ? remainingToday : Math.max(0, Math.min(remainingToday, cached.limit - cached.sent));
    const rows = await query<{ status: string; daily_limit: number | null }>(
      "SELECT status, daily_limit FROM campaigns WHERE id = ? LIMIT 1",
      [campaignId],
    );
    const campaign = rows[0];
    if (!campaign || campaign.status !== "active") return 0;
    const sentRows = await query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outreach_history WHERE campaign_id = ? AND sent_at IS NOT NULL AND sent_at >= ?",
      [campaignId, startOfUtcDay()],
    );
    const sent = Number(sentRows[0]?.n ?? 0);
    const limit = campaign.daily_limit === null ? null : Number(campaign.daily_limit);
    campaignSentCache.set(campaignId, { sent, limit });
    return limit === null ? remainingToday : Math.max(0, Math.min(remainingToday, limit - sent));
  }

  while (remainingToday > 0 && Date.now() < deadline) {
    const due = await query<{
      id: string;
      campaign_id: string;
      email: string;
      business_key: string;
      subject: string;
      body: string;
      attempts: number;
      max_attempts: number;
      rfc_message_id: string;
    }>(
      `SELECT m.id, m.campaign_id, m.email, m.business_key, m.subject, m.body,
              m.attempts, m.max_attempts, m.rfc_message_id
       FROM outreach_messages m
       JOIN campaigns c ON c.id = m.campaign_id
       WHERE m.status IN ('queued', 'retry')
         AND c.status = 'active'
         AND m.scheduled_at <= ?
         AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
       ORDER BY m.scheduled_at ASC, m.created_at ASC
       LIMIT 1`,
      [nowIso(), nowIso()],
    );
    const message = due[0];
    if (!message) break;

    const suppressed = await query<{ email: string }>("SELECT email FROM suppressions WHERE email = ? LIMIT 1", [message.email]);
    if (suppressed.length > 0) {
      const now = nowIso();
      await batch([
        {
          sql: "UPDATE outreach_messages SET status = 'skipped', error = 'recipient suppressed', updated_at = ? WHERE id = ?",
          args: [now, message.id],
        },
        {
          sql: "UPDATE outreach_history SET status = 'unsubscribed', updated_at = ? WHERE email = ? AND business_key = ? AND status IN ('queued', 'sent')",
          args: [now, message.email, message.business_key],
        },
      ]);
      summary.skipped += 1;
      continue;
    }

    const existingHistory = await query<{ status: string }>(
      "SELECT status FROM outreach_history WHERE email = ? OR business_key = ? LIMIT 1",
      [message.email, message.business_key],
    );
    const historyStatus = existingHistory[0]?.status;
    if (historyStatus && !["queued"].includes(historyStatus)) {
      await run(
        "UPDATE outreach_messages SET status = 'skipped', error = ?, updated_at = ? WHERE id = ?",
        [`outreach history status: ${historyStatus}`, nowIso(), message.id],
      );
      summary.skipped += 1;
      continue;
    }

    const sentToProspect = await query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM outreach_messages WHERE email = ? AND status = 'sent'",
      [message.email],
    );
    if (Number(sentToProspect[0]?.n ?? 0) >= maxPerProspect) {
      await run(
        "UPDATE outreach_messages SET status = 'skipped', error = ?, updated_at = ? WHERE id = ?",
        ["max emails per prospect reached", nowIso(), message.id],
      );
      summary.skipped += 1;
      continue;
    }

    const freshness = await ensureLeadFreshForSend(message.email);
    if (!freshness.ok) {
      if (freshness.outcome === "retryable" || freshness.outcome === "provider_error" || freshness.outcome === "pending") {
        await run(
          `UPDATE outreach_messages
           SET status = 'retry', next_attempt_at = ?, error = ?, updated_at = ?
           WHERE id = ? AND status IN ('queued', 'retry')`,
          [
            new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            `Pre-send re-verification deferred: ${freshness.reason ?? freshness.outcome}`.slice(0, 500),
            nowIso(),
            message.id,
          ],
        );
        summary.retried += 1;
        log?.("warn", `Pre-send re-verification deferred for ${message.email}`, {
          messageId: message.id,
          outcome: freshness.outcome,
        });
        continue;
      }
      await batch([
        {
          sql: "UPDATE outreach_messages SET status = 'skipped', error = ?, updated_at = ? WHERE id = ?",
          args: [`Pre-send verification failed: ${freshness.reason ?? freshness.outcome}`.slice(0, 500), nowIso(), message.id],
        },
        {
          sql: "UPDATE outreach_history SET status = 'failed_permanent', error = ?, updated_at = ? WHERE email = ? AND business_key = ? AND status = 'queued'",
          args: [`Pre-send verification failed: ${freshness.reason ?? freshness.outcome}`.slice(0, 500), nowIso(), message.email, message.business_key],
        },
      ]);
      summary.skipped += 1;
      continue;
    }

    if (hourlySent >= hourlyLimit) {
      summary.reason = `Hourly sending limit reached (${hourlySent}/${hourlyLimit}).`;
      break;
    }

    const campaignCapacity = await campaignRemaining(message.campaign_id);
    if (campaignCapacity <= 0) {
      // Campaign hit its own limit; skip it for this run by peeking next message
      // from another campaign. Mark this message scheduled tomorrow if it is the
      // only one so the loop does not spin.
      await run(
        "UPDATE outreach_messages SET scheduled_at = ?, updated_at = ? WHERE id = ?",
        [new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), nowIso(), message.id],
      );
      continue;
    }

    const claimedAt = nowIso();
    const claimed = await run(
      `UPDATE outreach_messages
       SET status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'retry')`,
      [claimedAt, message.id],
    );
    if (claimed === 0) continue;

    const attempts = message.attempts + 1;
    try {
      let headerUnsubscribeUrl: string | undefined;
      try {
        const base = (process.env.APP_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
        headerUnsubscribeUrl = `${base}/api/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken(message.email, message.business_key))}`;
      } catch {
        headerUnsubscribeUrl = undefined;
      }
      const result = await sendGmailMessage({
        fromEmail: account.email,
        fromName: (await getSetting("sender_name", "")) || undefined,
        to: message.email,
        subject: message.subject,
        text: message.body,
        rfcMessageId: message.rfc_message_id,
        unsubscribeUrl: headerUnsubscribeUrl,
      });
      const sentAt = nowIso();
      await batch([
        {
          sql: `UPDATE outreach_messages
                SET status = 'sent', sent_at = ?, gmail_message_id = ?, gmail_thread_id = ?,
                    error = NULL, updated_at = ?
                WHERE id = ?`,
          args: [sentAt, result.id, result.threadId, sentAt, message.id],
        },
        {
          sql: `UPDATE outreach_history
                SET status = 'sent', sent_at = ?, gmail_message_id = ?, gmail_thread_id = ?,
                    message_id = COALESCE(message_id, ?), error = NULL, updated_at = ?
                WHERE email = ? AND business_key = ?`,
          args: [sentAt, result.id, result.threadId, message.id, sentAt, message.email, message.business_key],
        },
        {
          sql: `UPDATE leads
                SET outreach_status = 'sent', last_contacted_at = ?,
                    assigned_campaign_id = COALESCE(assigned_campaign_id, ?), updated_at = ?
                WHERE email = ?`,
          args: [sentAt, message.campaign_id, sentAt, message.email],
        },
      ]);
      summary.sent += 1;
      remainingToday -= 1;
      hourlySent += 1;
      const cached = campaignSentCache.get(message.campaign_id);
      if (cached) cached.sent += 1;
      log?.("info", `Sent outreach to ${message.email}`, {
        messageId: message.id,
        gmailMessageId: result.id,
        remainingToday,
      });
      if (delayMs > 0 && remainingToday > 0 && Date.now() + delayMs < deadline) await sleep(delayMs);
    } catch (error) {
      const kind = error instanceof GmailError ? error.kind : "temporary";
      const messageText = error instanceof Error ? error.message : String(error);
      if (kind === "auth") {
        // Not the recipient's fault: release the claim without burning an attempt.
        await run(
          `UPDATE outreach_messages
           SET status = 'queued', attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
               error = ?, updated_at = ?
           WHERE id = ?`,
          [messageText.slice(0, 500), nowIso(), message.id],
        );
        await pauseAutomation(`Gmail authentication/permission failure: ${messageText}`, "gmail_send");
        await notify({
          type: "gmail_auth",
          level: "error",
          title: "Gmail authentication failure",
          message: `Gmail SMTP authentication/permission failed and automation was paused. Check the Gmail App Password and account status. ${messageText}`.slice(0, 2000),
          dedupeKey: `gmail_auth:${new Date().toISOString().slice(0, 10)}:${error instanceof GmailError ? error.kind : "auth"}`,
          data: { source: "gmail_send" },
        });
        summary.paused = true;
        summary.reason = messageText;
        log?.("error", "Gmail auth failure; automation paused", { error: messageText });
        break;
      }
      if (kind === "rate_limit") {
        // Provider restriction/limit: release the claim without burning an
        // attempt and pause automation until the owner reviews it.
        await run(
          `UPDATE outreach_messages
           SET status = 'queued', attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
               error = ?, updated_at = ?
           WHERE id = ?`,
          [messageText.slice(0, 500), nowIso(), message.id],
        );
        await run(
          "UPDATE outreach_history SET error = ?, updated_at = ? WHERE email = ? AND business_key = ?",
          [messageText.slice(0, 500), nowIso(), message.email, message.business_key],
        );
        await pauseAutomation(`Gmail sending restriction/rate limit: ${messageText}`, "gmail_send");
        summary.paused = true;
        summary.reason = messageText;
        log?.("error", "Gmail rate limit/provider restriction; automation paused", { error: messageText });
        break;
      }
      if (kind === "temporary") {
        if (attempts >= message.max_attempts) {
          await markMessagePermanentFailure(message.id, message.email, message.business_key, `Temporary failure exhausted retries: ${messageText}`, false);
          summary.failed += 1;
        } else {
          const backoff = 5 * 60 * 1000 * 2 ** Math.max(0, attempts - 1);
          await run(
            `UPDATE outreach_messages
             SET status = 'retry', next_attempt_at = ?, error = ?, updated_at = ?
             WHERE id = ?`,
            [new Date(Date.now() + backoff).toISOString(), messageText.slice(0, 500), nowIso(), message.id],
          );
          await run(
            "UPDATE outreach_history SET error = ?, updated_at = ? WHERE email = ? AND business_key = ?",
            [messageText.slice(0, 500), nowIso(), message.email, message.business_key],
          );
          summary.retried += 1;
        }
        log?.("warn", `Temporary Gmail failure for ${message.email}`, { error: messageText, attempts });
      } else if (kind === "recipient") {
        await markRecipientBounce(message.id, message.email, message.business_key, messageText);
        summary.failed += 1;
        summary.bounced += 1;
        await applySendingSafety();
        log?.("warn", `Recipient rejected by Gmail SMTP for ${message.email}`, { error: messageText });
      } else {
        await markMessagePermanentFailure(message.id, message.email, message.business_key, messageText, true);
        summary.failed += 1;
        log?.("error", `Permanent Gmail failure for ${message.email}`, { error: messageText });
      }
    }
  }

  summary.remainingToday = remainingToday;
  return summary;
}

export async function syncGmailAndSafety(options: {
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}) {
  try {
    const sync = await syncGmailActivity();
    const safety = await applySendingSafety();
    if (sync.skipped) {
      options.log?.("warn", `Gmail sync skipped: ${sync.reason}`);
    } else {
      options.log?.("info", `Gmail sync scanned ${sync.scanned} message(s)`, {
        bounced: sync.bounced,
        replies: sync.replies,
      });
    }
    if (safety.paused) {
      options.log?.("warn", `Sending paused automatically: ${safety.reason}`);
    }
    return { sync, safety };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof GmailError && error.kind === "auth") {
      await pauseAutomation(`Gmail authentication failure during sync: ${message}`, "gmail_sync");
      await notify({
        type: "gmail_auth",
        level: "error",
        title: "Gmail authentication failure during inbox sync",
        message: `Gmail inbox sync authentication failed and sending was paused. Check the Gmail App Password and IMAP access. ${message}`.slice(0, 2000),
        dedupeKey: `gmail_auth:${new Date().toISOString().slice(0, 10)}:sync`,
        data: { source: "gmail_sync" },
      });
    }
    options.log?.("error", `Gmail sync failed: ${message}`);
    throw error;
  }
}

export async function getCampaignSummaries() {
  const campaigns = await query<CampaignRow>("SELECT * FROM campaigns ORDER BY created_at ASC");
  const counts = await query<{ campaign_id: string; status: string; n: number }>(
    "SELECT campaign_id, status, COUNT(*) AS n FROM outreach_messages GROUP BY campaign_id, status",
  );
  const templates = await query<TemplateRow>("SELECT * FROM email_templates ORDER BY created_at ASC");
  return campaigns.map((campaign) => {
    const byStatus: Record<string, number> = {};
    for (const row of counts) {
      if (row.campaign_id === campaign.id) byStatus[row.status] = Number(row.n);
    }
    return { ...campaign, counts: byStatus };
  }).map((campaign) => ({ campaign, templateCount: templates.length, templates }));
}
