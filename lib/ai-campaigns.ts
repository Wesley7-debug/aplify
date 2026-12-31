import { randomUUID } from "node:crypto";
import { batch, getSetting, nowIso, query, run, setSetting } from "@/lib/db";
import {
  countEligibleLeadsForTarget,
  findEligibleLeadsForCampaign,
  generateCampaignMessages,
  renderTemplate,
  type CampaignRow,
  type EligibleLead,
  type TemplateRow,
} from "@/lib/campaigns";
import {
  generateCampaignTemplate,
  getAiPublicStatus,
  normalizeAiNotes,
  saveAiProviderSettings,
  type AiPublicStatus,
  type CampaignQualificationMode,
  type GeneratedCampaignTemplate,
} from "@/lib/ai/provider";
import { dayKey } from "@/lib/automation";
import { getQualificationMode } from "@/lib/autonomy";
import { COUNTRIES, findCountry } from "@/lib/discovery/catalog";
import { unsubscribeUrl } from "@/lib/unsubscribe";

/**
 * AI campaign orchestration on top of the existing campaigns/messages queue.
 *
 * One campaign + template is generated per UTC day and target selection
 * (idempotent via `campaigns.generation_key`). Personalization happens per
 * recipient when outreach messages are queued, using only fields we actually
 * hold about the business. Manual approval mode creates drafts; autopilot
 * activates the campaign automatically.
 */

export const AI_COUNTRY_NAMES: readonly string[] = COUNTRIES.map((country) => country.name);

export interface AiTarget {
  country: string;
  city: string | null;
  industry: string;
}

export function normalizeAiCountry(value: string | null | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw) return "Nigeria";
  return findCountry(raw)?.name ?? "Nigeria";
}

function industryNeeds(industry: string): string {
  const value = industry.toLowerCase();
  if (/restaurant|cafe|bar|food|bakery|catering|hotel|lodge|hospitality/.test(value)) {
    return "Customers often look for opening hours, location, menu, booking or contact details on a phone before visiting or ordering.";
  }
  if (/plumb|electric|hvac|roof|carpent|construct|builder|contractor|repair|mechanic|cleaning|landscap/.test(value)) {
    return "Customers often compare services, service area, credibility and a simple way to request a quote or call.";
  }
  if (/clinic|dentist|doctor|medical|health|therapy|salon|barber|spa|wellness|gym|fitness/.test(value)) {
    return "Customers often check services, practitioner or team information, opening hours and easy appointment/contact options.";
  }
  if (/law|account|consult|agency|finance|insurance|real estate|architect|design|studio|professional/.test(value)) {
    return "Clients often look for clear expertise, service descriptions, proof of work and a straightforward enquiry route.";
  }
  if (/retail|shop|store|boutique|fashion|furniture|electronics|market/.test(value)) {
    return "Shoppers often want clear product or service ranges, location, delivery/contact information and mobile-friendly browsing.";
  }
  return "Customers often look for clear service information, location/contact details and an easy way to get in touch on mobile.";
}

function variantSeedFor(day: string, target: AiTarget): number {
  const value = `${day}|${target.country}|${target.city ?? ""}|${target.industry}`;
  let seed = 0;
  for (let index = 0; index < value.length; index += 1) seed = (seed * 31 + value.charCodeAt(index)) % 9973;
  return seed;
}

async function loadVerifiedProspectFacts(
  target: AiTarget,
  qualificationMode: CampaignQualificationMode,
): Promise<{ count: number; facts: string[] }> {
  const campaignLike = {
    kind: "ai",
    target_country: target.country,
    target_city: target.city,
    target_industry: target.industry,
    qualification_mode: qualificationMode,
  };
  const [count, leads] = await Promise.all([
    countEligibleLeadsForTarget(campaignLike),
    findEligibleLeadsForCampaign(campaignLike, 5),
  ]);
  const facts = leads.map((lead) => {
    const location = [lead.city, lead.region, lead.country].filter(Boolean).join(", ") || "unspecified location";
    const category = lead.category ?? lead.trade_key ?? "local business";
    const websiteStatus =
      lead.website_status === "has_website"
        ? "official website published in public data"
        : "no official website in public data";
    return `Verified qualified prospect profile: category ${category}; location ${location}; website status: ${websiteStatus}; qualification score ${lead.qualification_score ?? "n/a"}; source ${lead.source ?? "public data"}. Do not reference this specific business by name in the template.`;
  });
  return { count, facts };
}

async function loadCampaignGuidance(): Promise<{ goals: string; constraints: string }> {
  const goals =
    ((await getSetting("ai_campaign_goal", "")) || "").trim() ||
    "Start a genuine conversation and invite a short reply if the service is relevant.";
  const constraints =
    ((await getSetting("ai_campaign_constraints", "")) || "").trim() ||
    "No fabricated claims, no pressure, concise, accurate sender identity, and a clear opt-out.";
  return { goals, constraints };
}

export async function isAiAutopilotEnabled(): Promise<boolean> {
  return (await getSetting("ai_autopilot", "false")) === "true";
}

export async function getAiTarget(): Promise<AiTarget> {
  return {
    country: normalizeAiCountry(await getSetting("ai_target_country", "Nigeria")),
    city: ((await getSetting("ai_target_city", "")) || "").trim() || null,
    industry: ((await getSetting("ai_target_industry", "Restaurants")) || "Restaurants").trim() || "Restaurants",
  };
}

export async function getAiCampaignNotes(): Promise<string> {
  return normalizeAiNotes(await getSetting("ai_notes", ""));
}

export function aiGenerationKey(day: string, target: AiTarget): string {
  return [day, target.country.toLowerCase(), (target.city ?? "all").toLowerCase(), target.industry.toLowerCase()].join("|");
}

interface GeneratedResult {
  campaign: CampaignRow;
  template: TemplateRow;
  created: boolean;
  refreshed: boolean;
  warning: string | null;
}

async function loadCampaign(id: string): Promise<CampaignRow | null> {
  const rows = await query<CampaignRow>("SELECT * FROM campaigns WHERE id = ? LIMIT 1", [id]);
  return rows[0] ?? null;
}

async function loadTemplate(id: string | null): Promise<TemplateRow | null> {
  if (!id) return null;
  const rows = await query<TemplateRow>("SELECT * FROM email_templates WHERE id = ? LIMIT 1", [id]);
  return rows[0] ?? null;
}

async function saveGeneratedTemplateAndCampaign(input: {
  day: string;
  target: AiTarget;
  generated: GeneratedCampaignTemplate;
  autopilot: boolean;
  existingCampaign?: CampaignRow | null;
  templateId?: string | null;
  actor?: string;
  qualificationMode: CampaignQualificationMode;
}): Promise<GeneratedResult> {
  const now = nowIso();
  const { day, target, generated, autopilot, existingCampaign, qualificationMode } = input;
  const templateName = `AI ${target.industry} — ${target.city ? `${target.city}, ` : ""}${target.country} — ${day}`;
  let templateId = input.templateId ?? existingCampaign?.template_id ?? null;
  if (existingCampaign && input.templateId) {
    await run(
      "UPDATE email_templates SET name = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?",
      [templateName.slice(0, 140), generated.subject, generated.body, now, input.templateId],
    );
  } else {
    templateId = `tpl_ai_${randomUUID().slice(0, 10)}`;
    await run(
      `INSERT INTO email_templates (id, name, subject, body, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
      [templateId, templateName.slice(0, 140), generated.subject, generated.body, now, now],
    );
  }

  if (existingCampaign) {
    const nextStatus =
      existingCampaign.status === "active"
        ? "active"
        : autopilot && existingCampaign.status === "draft"
          ? "active"
          : existingCampaign.status;
    const approvalNeeded = nextStatus === "active" && !existingCampaign.approved_at;
    await run(
      `UPDATE campaigns
       SET name = ?, description = ?, template_id = ?, target_country = ?, target_city = ?,
           target_industry = ?, qualification_mode = ?, generation_day = ?, generation_key = ?, ai_provider = ?,
           ai_model = ?, generation_source = ?, generation_warning = ?, status = ?,
           approved_at = CASE WHEN ? THEN COALESCE(approved_at, ?) ELSE approved_at END,
           approved_by = CASE WHEN ? THEN COALESCE(approved_by, ?) ELSE approved_by END,
           updated_at = ?
       WHERE id = ?`,
      [
        `AI Daily — ${target.industry}${target.city ? ` in ${target.city}` : ` in ${target.country}`} — ${day}`,
        "AI-generated daily campaign with per-recipient personalization.",
        templateId,
        target.country,
        target.city,
        target.industry,
        qualificationMode,
        day,
        aiGenerationKey(day, target),
        generated.provider,
        generated.model,
        generated.source,
        generated.warning ?? null,
        nextStatus,
        approvalNeeded ? 1 : 0,
        now,
        approvalNeeded ? 1 : 0,
        approvalNeeded ? input.actor ?? (autopilot ? "autopilot" : "admin") : "",
        now,
        existingCampaign.id,
      ],
    );
    // Clear queued-but-unsent messages so regenerated copy is used for leads
    // that were never actually attempted. Sent messages/history are preserved.
    const queued = await query<{ id: string }>(
      "SELECT id FROM outreach_messages WHERE campaign_id = ? AND status = 'queued' AND attempts = 0",
      [existingCampaign.id],
    );
    if (queued.length > 0) {
      const statements = queued.flatMap((row) => [
        {
          sql: "DELETE FROM outreach_history WHERE campaign_id = ? AND message_id = ? AND status = 'queued'",
          args: [existingCampaign.id, row.id],
        },
        {
          sql: "DELETE FROM outreach_messages WHERE id = ? AND campaign_id = ? AND status = 'queued' AND attempts = 0",
          args: [row.id, existingCampaign.id],
        },
      ]);
      await batch(statements);
    }
  } else {
    templateId = templateId ?? `tpl_ai_${randomUUID().slice(0, 10)}`;
    const campaignId = `camp_ai_${day.replaceAll("-", "")}_${randomUUID().slice(0, 8)}`;
    const generationKey = aiGenerationKey(day, target);
    const status = autopilot ? "active" : "draft";
    const inserted = await run(
      `INSERT OR IGNORE INTO campaigns (
         id, name, description, status, template_id, daily_limit, kind,
         target_country, target_city, target_industry, qualification_mode, generation_day, generation_key,
         ai_provider, ai_model, generation_source, generation_warning,
         approved_at, approved_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, NULL, 'ai', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        campaignId,
        `AI Daily — ${target.industry}${target.city ? ` in ${target.city}` : ` in ${target.country}`} — ${day}`,
        "AI-generated daily campaign with per-recipient personalization.",
        status,
        templateId,
        target.country,
        target.city,
        target.industry,
        qualificationMode,
        day,
        generationKey,
        generated.provider,
        generated.model,
        generated.source,
        generated.warning ?? null,
        autopilot ? now : null,
        autopilot ? input.actor ?? "autopilot" : null,
        now,
        now,
      ],
    );
    if (inserted === 0) {
      // Another worker/admin created the same daily campaign first. Reuse it
      // and remove only the unused template row we just created.
      const existingRows = await query<CampaignRow>(
        "SELECT * FROM campaigns WHERE generation_key = ? LIMIT 1",
        [generationKey],
      );
      const existing = existingRows[0];
      if (existing) {
        if (!existing.template_id) {
          await run("UPDATE campaigns SET template_id = ?, updated_at = ? WHERE id = ?", [templateId, now, existing.id]);
          existing.template_id = templateId;
        } else {
          await run("DELETE FROM email_templates WHERE id = ? AND id NOT IN (SELECT template_id FROM campaigns WHERE template_id IS NOT NULL)", [templateId]);
        }
        const template = await loadTemplate(existing.template_id);
        return {
          campaign: existing,
          template: template ?? {
            id: existing.template_id ?? templateId,
            name: templateName,
            subject: generated.subject,
            body: generated.body,
            active: 1,
            created_at: now,
            updated_at: now,
          },
          created: false,
          refreshed: false,
          warning: existing.generation_warning ?? generated.warning ?? null,
        };
      }
    }
  }

  const campaign = await loadCampaign(existingCampaign?.id ?? (await query<{ id: string }>(
    "SELECT id FROM campaigns WHERE generation_key = ? LIMIT 1",
    [aiGenerationKey(day, target)],
  ))[0]?.id ?? "");
  const template = await loadTemplate(templateId);
  if (!campaign || !template) throw new Error("Could not save AI campaign template.");
  return {
    campaign,
    template,
    created: !existingCampaign,
    refreshed: Boolean(existingCampaign),
    warning: generated.warning ?? null,
  };
}

export async function generateAiCampaign(options: {
  day?: string;
  target?: AiTarget;
  autopilot?: boolean;
  actor?: string;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}): Promise<GeneratedResult> {
  const day = options.day ?? dayKey();
  const target = options.target ?? (await getAiTarget());
  const autopilot = options.autopilot ?? (await isAiAutopilotEnabled());
  const key = aiGenerationKey(day, target);
  const existingRows = await query<CampaignRow>(
    "SELECT * FROM campaigns WHERE generation_key = ? LIMIT 1",
    [key],
  );
  const existing = existingRows[0] ?? null;
  if (existing) {
    const template = await loadTemplate(existing.template_id);
    if (template) {
      return {
        campaign: existing,
        template,
        created: false,
        refreshed: false,
        warning: existing.generation_warning ?? null,
      };
    }
  }
  const qualificationMode = await getQualificationMode();
  const senderName = (await getSetting("sender_name", "")) || "Aplify";
  const notes = await getAiCampaignNotes();
  const prospectData = await loadVerifiedProspectFacts(target, qualificationMode);
  const guidance = await loadCampaignGuidance();
  const generated = await generateCampaignTemplate({
    industry: target.industry,
    country: target.country,
    city: target.city,
    senderName,
    notes,
    qualificationMode,
    prospectFacts: prospectData.facts,
    prospectCount: prospectData.count,
    goals: guidance.goals,
    constraints: guidance.constraints,
    industryNeeds: industryNeeds(target.industry),
    variantSeed: variantSeedFor(day, target),
  });
  const result = await saveGeneratedTemplateAndCampaign({
    day,
    target,
    generated,
    autopilot,
    actor: options.actor,
    existingCampaign: existing,
    qualificationMode,
  });
  options.log?.("info", `AI campaign ${result.created ? "generated" : "loaded"} for ${target.industry} in ${target.city ?? target.country}`, {
    campaignId: result.campaign.id,
    source: generated.source,
    warning: generated.warning,
  });
  return result;
}

export async function regenerateAiCampaign(
  campaignId: string,
  actor = "admin",
): Promise<GeneratedResult> {
  const existing = await loadCampaign(campaignId);
  if (!existing) throw new Error("Campaign not found.");
  if (existing.kind !== "ai") throw new Error("Only AI campaigns have a generated template.");
  const target: AiTarget = {
    country: normalizeAiCountry(existing.target_country),
    city: existing.target_city?.trim() || null,
    industry: (existing.target_industry ?? "Restaurants").trim() || "Restaurants",
  };
  const day = existing.generation_day || dayKey();
  const qualificationMode = await getQualificationMode();
  const senderName = (await getSetting("sender_name", "")) || "Aplify";
  const notes = await getAiCampaignNotes();
  const prospectData = await loadVerifiedProspectFacts(target, qualificationMode);
  const guidance = await loadCampaignGuidance();
  const generated = await generateCampaignTemplate({
    industry: target.industry,
    country: target.country,
    city: target.city,
    senderName,
    notes,
    qualificationMode,
    prospectFacts: prospectData.facts,
    prospectCount: prospectData.count,
    goals: guidance.goals,
    constraints: guidance.constraints,
    industryNeeds: industryNeeds(target.industry),
    variantSeed: variantSeedFor(day, target),
  });
  return saveGeneratedTemplateAndCampaign({
    day,
    target,
    generated,
    autopilot: await isAiAutopilotEnabled(),
    existingCampaign: existing,
    templateId: existing.template_id,
    actor,
    qualificationMode,
  });
}

export async function approveAiCampaign(campaignId: string, actor = "admin"): Promise<CampaignRow> {
  const existing = await loadCampaign(campaignId);
  if (!existing) throw new Error("Campaign not found.");
  if (existing.kind !== "ai") throw new Error("Only AI campaigns can be approved here.");
  if (existing.status === "active") return existing;
  const now = nowIso();
  await run(
    `UPDATE campaigns
     SET status = 'active', approved_at = COALESCE(approved_at, ?), approved_by = COALESCE(approved_by, ?), updated_at = ?
     WHERE id = ?`,
    [now, actor, now, campaignId],
  );
  const updated = await loadCampaign(campaignId);
  if (!updated) throw new Error("Campaign not found.");
  return updated;
}

export async function setAiCampaignStatus(campaignId: string, status: "active" | "paused"): Promise<CampaignRow> {
  const existing = await loadCampaign(campaignId);
  if (!existing) throw new Error("Campaign not found.");
  if (existing.kind !== "ai") throw new Error("Only AI campaigns can be controlled here.");
  if (status === "active" && existing.status === "draft") {
    throw new Error("Approve the draft campaign before starting sending.");
  }
  await run("UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?", [status, nowIso(), campaignId]);
  const updated = await loadCampaign(campaignId);
  if (!updated) throw new Error("Campaign not found.");
  return updated;
}

export interface AiCampaignPreviewMessage {
  email: string;
  businessName: string;
  subject: string;
  body: string;
  sample: boolean;
}

export interface AiCampaignPreview {
  campaignId: string | null;
  campaignName: string | null;
  status: string | null;
  subject: string;
  body: string;
  messages: AiCampaignPreviewMessage[];
  sample: boolean;
}

function previewVars(lead: Pick<EligibleLead, "business_name" | "category" | "trade_key" | "city" | "region" | "country" | "email" | "source">, unsubLink: string, senderName: string) {
  return {
    business_name: lead.business_name || "your business",
    category: lead.category ?? "local business",
    trade: lead.trade_key ?? lead.category ?? "local business",
    city: lead.city ?? lead.region ?? "",
    region: lead.region ?? "",
    country: lead.country ?? "",
    email: lead.email,
    source: lead.source ?? "",
    sender_name: senderName,
    unsubscribe_url: unsubLink,
  };
}

export async function getAiCampaignPreview(campaignId?: string | null, limit = 3): Promise<AiCampaignPreview> {
  const day = dayKey();
  const campaign = campaignId
    ? await loadCampaign(campaignId)
    : (
        await query<CampaignRow>(
          `SELECT * FROM campaigns WHERE kind = 'ai'
           ORDER BY CASE WHEN generation_day = ? THEN 0 ELSE 1 END, created_at DESC LIMIT 1`,
          [day],
        )
      )[0] ?? null;
  if (!campaign) {
    return {
      campaignId: null,
      campaignName: null,
      status: null,
      subject: "",
      body: "",
      messages: [],
      sample: true,
    };
  }
  const template = await loadTemplate(campaign.template_id);
  const senderName = (await getSetting("sender_name", "")) || "Aplify";
  const subjectTemplate = template?.subject ?? "";
  const bodyTemplate = template?.body ?? "";
  if (!subjectTemplate || !bodyTemplate) {
    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      status: campaign.status,
      subject: subjectTemplate,
      body: bodyTemplate,
      messages: [],
      sample: true,
    };
  }

  const safeLimit = Math.max(1, Math.min(limit, 10));
  const queuedMessages = await query<{
    email: string;
    subject: string;
    body: string;
    business_name: string | null;
  }>(
    `SELECT m.email, m.subject, m.body,
            COALESCE(NULLIF(l.business_name, ''), b.name, '') AS business_name
     FROM outreach_messages m
     LEFT JOIN leads l ON l.id = m.lead_id
     LEFT JOIN businesses b ON b.id = m.business_id
     WHERE m.campaign_id = ?
     ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    [campaign.id, safeLimit],
  );
  if (queuedMessages.length > 0) {
    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      status: campaign.status,
      subject: subjectTemplate,
      body: bodyTemplate,
      messages: queuedMessages.map((row) => ({
        email: row.email,
        businessName: row.business_name || row.email,
        subject: row.subject,
        body: row.body,
        sample: false,
      })),
      sample: false,
    };
  }

  const leads = await findEligibleLeadsForCampaign(campaign, safeLimit);
  const messages: AiCampaignPreviewMessage[] = [];
  const sender = senderName;
  if (leads.length > 0) {
    for (const lead of leads) {
      let link: string;
      try {
        link = unsubscribeUrl(lead.email, lead.business_key);
      } catch {
        link = `${(process.env.APP_BASE_URL || "http://localhost:3000").replace(/\/+$/, "")}/api/unsubscribe?token=preview`;
      }
      const vars = previewVars(lead, link, sender);
      messages.push({
        email: lead.email,
        businessName: lead.business_name || lead.email,
        subject: renderTemplate(subjectTemplate, vars).replace(/[\r\n]+/g, " ").trim(),
        body: renderTemplate(bodyTemplate, vars).trim(),
        sample: false,
      });
    }
  } else {
    const target = {
      country: campaign.target_country ?? "Nigeria",
      city: campaign.target_city ?? null,
      industry: campaign.target_industry ?? "local businesses",
    };
    const sampleLead = {
      business_name: "Example Business",
      category: target.industry,
      trade_key: target.industry,
      city: target.city ?? "Lagos",
      region: target.city ?? "",
      country: target.country,
      email: "owner@example.com",
      source: "sample",
    };
    const link = `${(process.env.APP_BASE_URL || "http://localhost:3000").replace(/\/+$/, "")}/api/unsubscribe?token=preview`;
    const vars = previewVars(sampleLead, link, sender);
    messages.push({
      email: sampleLead.email,
      businessName: sampleLead.business_name,
      subject: renderTemplate(subjectTemplate, vars).replace(/[\r\n]+/g, " ").trim(),
      body: renderTemplate(bodyTemplate, vars).trim(),
      sample: true,
    });
  }
  return {
    campaignId: campaign.id,
    campaignName: campaign.name,
    status: campaign.status,
    subject: subjectTemplate,
    body: bodyTemplate,
    messages,
    sample: messages.every((message) => message.sample),
  };
}

export interface SaveAiSettingsInput {
  provider?: unknown;
  model?: unknown;
  apiKey?: unknown;
  baseUrl?: unknown;
  clearApiKey?: unknown;
  autopilot?: unknown;
  targetCountry?: unknown;
  targetCity?: unknown;
  targetIndustry?: unknown;
  notes?: unknown;
  campaignGoal?: unknown;
  campaignConstraints?: unknown;
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1" || value === 1) return true;
  if (value === "false" || value === "0" || value === 0) return false;
  return fallback;
}

export async function saveAiCampaignSettings(input: SaveAiSettingsInput): Promise<{
  status: AiPublicStatus;
  autopilot: boolean;
  target: AiTarget;
  notes: string;
  approvedTodayDraft: boolean;
}> {
  const aiStatus = await saveAiProviderSettings({
    provider: input.provider,
    model: input.model,
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    clearApiKey: input.clearApiKey,
  });
  const previousAutopilot = await isAiAutopilotEnabled();
  const autopilot = input.autopilot === undefined ? previousAutopilot : parseBoolean(input.autopilot, previousAutopilot);
  await setSetting("ai_autopilot", autopilot ? "true" : "false");

  if (input.targetCountry !== undefined) {
    if (typeof input.targetCountry !== "string") throw new Error("Target country must be text.");
    const raw = input.targetCountry.trim();
    const valid = findCountry(raw)?.name;
    if (!valid) throw new Error("Target country is not in the supported worldwide country catalogue.");
    await setSetting("ai_target_country", valid);
  }
  if (input.targetCity !== undefined) {
    if (typeof input.targetCity !== "string") throw new Error("Target city must be text.");
    const city = input.targetCity.trim().slice(0, 100);
    await setSetting("ai_target_city", city);
  }
  if (input.targetIndustry !== undefined) {
    if (typeof input.targetIndustry !== "string") throw new Error("Target industry must be text.");
    const industry = input.targetIndustry.trim().slice(0, 120);
    if (!industry) throw new Error("Target industry is required.");
    await setSetting("ai_target_industry", industry);
  }
  if (input.notes !== undefined) {
    if (typeof input.notes !== "string") throw new Error("Campaign notes must be text.");
    await setSetting("ai_notes", normalizeAiNotes(input.notes));
  }
  if (input.campaignGoal !== undefined) {
    if (typeof input.campaignGoal !== "string") throw new Error("Campaign goal must be text.");
    await setSetting("ai_campaign_goal", input.campaignGoal.trim().slice(0, 300));
  }
  if (input.campaignConstraints !== undefined) {
    if (typeof input.campaignConstraints !== "string") throw new Error("Campaign constraints must be text.");
    await setSetting("ai_campaign_constraints", input.campaignConstraints.trim().slice(0, 500));
  }

  let approvedTodayDraft = false;
  if (autopilot) {
    const now = nowIso();
    const changed = await run(
      `UPDATE campaigns
       SET status = 'active', approved_at = COALESCE(approved_at, ?), approved_by = COALESCE(approved_by, 'autopilot'), updated_at = ?
       WHERE kind = 'ai' AND generation_day = ? AND status = 'draft'`,
      [now, now, dayKey()],
    );
    approvedTodayDraft = changed > 0;
  }
  return {
    status: aiStatus,
    autopilot,
    target: await getAiTarget(),
    notes: await getAiCampaignNotes(),
    approvedTodayDraft,
  };
}

export interface AiCampaignSummary extends CampaignRow {
  counts: Record<string, number>;
  sentToday: number;
  templateName: string | null;
  templateSubject: string | null;
  templateBody: string | null;
  metrics: {
    queued: number;
    sent: number;
    replied: number;
    bounced: number;
    failed: number;
    replyRate: number;
    bounceRate: number;
  };
}

export interface AiCampaignsDashboard {
  status: AiPublicStatus;
  autopilot: boolean;
  day: string;
  target: AiTarget;
  notes: string;
  todayCampaign: AiCampaignSummary | null;
  availableLeads: number;
  campaigns: AiCampaignSummary[];
  preview: AiCampaignPreview | null;
}

export async function getAiCampaignsDashboard(day = dayKey()): Promise<AiCampaignsDashboard> {
  const [status, autopilot, target, notes, campaigns, templates, messageCounts, historyCounts, sentTodayRows] =
    await Promise.all([
      getAiPublicStatus(),
      isAiAutopilotEnabled(),
      getAiTarget(),
      getAiCampaignNotes(),
      query<CampaignRow>(
        "SELECT * FROM campaigns WHERE kind = 'ai' ORDER BY created_at DESC LIMIT 30",
      ),
      query<TemplateRow>("SELECT * FROM email_templates ORDER BY created_at ASC"),
      query<{ campaign_id: string; status: string; n: number }>(
        "SELECT campaign_id, status, COUNT(*) AS n FROM outreach_messages GROUP BY campaign_id, status",
      ),
      query<{ campaign_id: string; status: string; n: number }>(
        "SELECT campaign_id, status, COUNT(*) AS n FROM outreach_history WHERE campaign_id IS NOT NULL GROUP BY campaign_id, status",
      ),
      query<{ campaign_id: string; n: number }>(
        `SELECT campaign_id, COUNT(*) AS n FROM outreach_history
         WHERE campaign_id IS NOT NULL AND sent_at IS NOT NULL AND sent_at >= ?
         GROUP BY campaign_id`,
        [`${day}T00:00:00.000Z`],
      ),
    ]);

  const templateMap = new Map(templates.map((template) => [template.id, template]));
  const msgMap = new Map<string, Record<string, number>>();
  for (const row of messageCounts) {
    const bucket = msgMap.get(row.campaign_id) ?? {};
    bucket[row.status] = Number(row.n ?? 0);
    msgMap.set(row.campaign_id, bucket);
  }
  const histMap = new Map<string, Record<string, number>>();
  for (const row of historyCounts) {
    const bucket = histMap.get(row.campaign_id) ?? {};
    bucket[row.status] = Number(row.n ?? 0);
    histMap.set(row.campaign_id, bucket);
  }
  const sentTodayMap = new Map(sentTodayRows.map((row) => [row.campaign_id, Number(row.n ?? 0)]));

  const summaries: AiCampaignSummary[] = campaigns.map((campaign) => {
    const counts = msgMap.get(campaign.id) ?? {};
    const hist = histMap.get(campaign.id) ?? {};
    const template = campaign.template_id ? templateMap.get(campaign.template_id) ?? null : null;
    const sent = Number(counts.sent ?? 0);
    const replied = Number(hist.replied ?? 0);
    const bounced = Number(hist.bounced ?? 0);
    return {
      ...campaign,
      counts,
      sentToday: sentTodayMap.get(campaign.id) ?? 0,
      templateName: template?.name ?? null,
      templateSubject: template?.subject ?? null,
      templateBody: template?.body ?? null,
      metrics: {
        queued: Number(counts.queued ?? 0) + Number(counts.retry ?? 0) + Number(counts.sending ?? 0),
        sent,
        replied,
        bounced,
        failed: Number(counts.failed_permanent ?? 0),
        replyRate: sent > 0 ? replied / sent : 0,
        bounceRate: sent > 0 ? bounced / sent : 0,
      },
    };
  });
  const todayCampaign = summaries.find((campaign) => campaign.generation_day === day) ?? null;
  const availableLeads = await countEligibleLeadsForTarget({
    kind: "ai",
    target_country: target.country,
    target_city: target.city,
    target_industry: target.industry,
  });
  const preview = todayCampaign ? await getAiCampaignPreview(todayCampaign.id) : null;
  return {
    status,
    autopilot,
    day,
    target,
    notes,
    todayCampaign,
    availableLeads,
    campaigns: summaries,
    preview,
  };
}

export async function generateAiCampaignAndMessages(options: {
  day?: string;
  actor?: string;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}) {
  const day = options.day ?? dayKey();
  const ai = await generateAiCampaign({ day, actor: options.actor, log: options.log });
  const limit = Math.max(
    1,
    Math.floor(Number(await getSetting("campaign_daily_queue_target", "60")) || 60),
  );
  const messages = await generateCampaignMessages({ limit, log: options.log });
  return {
    ai: {
      campaignId: ai.campaign.id,
      name: ai.campaign.name,
      status: ai.campaign.status,
      templateId: ai.template.id,
      subject: ai.template.subject,
      provider: ai.campaign.ai_provider,
      model: ai.campaign.ai_model,
      source: ai.campaign.generation_source,
      warning: ai.warning,
      created: ai.created,
      refreshed: ai.refreshed,
    },
    messages,
  };
}
