import { randomUUID } from "node:crypto";
import { getAllSettings, nowIso, parseJson, query, run, setSetting } from "@/lib/db";
import { dayKey, getAutomationState, pauseAutomation, resumeAutomation } from "@/lib/automation";
import {
  attachBulkRunJob,
  createBulkDiscoveryRun,
  getActiveBulkRun,
  normalizeBulkInput,
  setBulkRunStatus,
  type BulkSource,
} from "@/lib/discovery/bulk";
import {
  approveAiCampaign,
  generateAiCampaign,
  getAiCampaignPreview,
  isAiAutopilotEnabled,
  regenerateAiCampaign,
  saveAiCampaignSettings,
  setAiCampaignStatus,
} from "@/lib/ai-campaigns";
import {
  disconnectGmail,
  getGmailPublicStatus,
  GmailError,
  saveGmailCredentials,
  sendTestEmail,
  testGmailConnectivity,
  type SmtpCredentialInput,
} from "@/lib/gmail";
import { suppressEmail } from "@/lib/suppressions";
import {
  PIPELINE_JOB_TYPES,
  cancelJob,
  enqueueJob,
  ensureAutomationCycle,
  findActiveJob,
  pauseJob,
  resetJobForRetry,
  resumeJob,
  type JobRow,
  type PipelineJobType,
} from "@/lib/worker";
import { ensureDailyWorkflow } from "@/lib/workflow";
import { getQualificationMode } from "@/lib/autonomy";
import { REGIONS, findCountry } from "@/lib/discovery/catalog";
import { markNotificationsRead } from "@/lib/notifications";

export class ActionError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "ActionError";
  }
}

export interface ActionResult {
  result: Record<string, unknown>;
  processQueue: boolean;
}

type Body = Record<string, unknown>;

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ActionError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function text(body: Body, key: string, label: string, options: { required?: boolean; max?: number } = {}): string {
  const value = body[key];
  if (value === undefined || value === null) {
    if (options.required) throw new ActionError(`${label} is required.`);
    return "";
  }
  if (typeof value !== "string") throw new ActionError(`${label} must be text.`);
  const trimmed = value.trim();
  if (options.required && !trimmed) throw new ActionError(`${label} is required.`);
  const max = options.max ?? 1000;
  if (trimmed.length > max) throw new ActionError(`${label} must be at most ${max} characters.`);
  return trimmed;
}

function optionalString(body: Body, key: string): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 500) : null;
}

interface NumericSetting {
  min: number;
  max: number;
  integer: boolean;
}

const NUMERIC_SETTINGS: Record<string, NumericSetting> = {
  daily_send_limit: { min: 1, max: 50, integer: true },
  max_daily_send_limit: { min: 1, max: 50, integer: true },
  ramp_current_limit: { min: 1, max: 50, integer: true },
  send_delay_ms: { min: 0, max: 60_000, integer: true },
  verification_concurrency: { min: 1, max: 16, integer: true },
  verification_max_attempts: { min: 1, max: 10, integer: true },
  verification_smtp_timeout_ms: { min: 1_000, max: 30_000, integer: true },
  discovery_max_records: { min: 10, max: 500, integer: true },
  discovery_query_budget: { min: 1, max: 20, integer: true },
  campaign_daily_queue_target: { min: 1, max: 300, integer: true },
  bounce_pause_threshold: { min: 0.01, max: 0.5, integer: false },
  bounce_min_sample: { min: 1, max: 500, integer: true },
  retention_days: { min: 1, max: 90, integer: true },
  hourly_send_limit: { min: 1, max: 50, integer: true },
  max_emails_per_prospect: { min: 1, max: 5, integer: true },
  qualification_min_score: { min: 0, max: 100, integer: true },
  verification_expiry_days: { min: 1, max: 180, integer: true },
  prospect_target: { min: 1, max: 1_000_000, integer: true },
  automation_cycle_hours: { min: 1, max: 24, integer: true },
  automation_window_minutes: { min: 10, max: 180, integer: true },
};

const BOOLEAN_SETTINGS = new Set([
  "send_ramp_enabled",
  "verification_smtp_enabled",
  "discovery_enabled",
  "sending_enabled",
  "deliverability_guard_enabled",
]);

const TEXT_SETTINGS: Record<string, number> = {
  sender_name: 100,
  ai_campaign_goal: 300,
  ai_campaign_constraints: 500,
};

function stringListSetting(value: unknown, label: string, max = 100): string[] {
  let items: string[] = [];
  if (Array.isArray(value)) {
    if (!value.every((item) => typeof item === "string")) {
      throw new ActionError(`${label} must be a list of text values.`);
    }
    items = value as string[];
  } else if (typeof value === "string") {
    const raw = value.trim();
    if (raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
          throw new Error("not a string array");
        }
        items = parsed as string[];
      } catch {
        throw new ActionError(`${label} must be a valid list.`);
      }
    } else {
      items = raw.split(/[\n,]+/);
    }
  } else {
    throw new ActionError(`${label} must be a list of text values.`);
  }
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of items) {
    const item = raw.trim().slice(0, max);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(item);
    if (clean.length >= 100) break;
  }
  if (clean.length === 0) throw new ActionError(`${label} must contain at least one value.`);
  return clean;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1" || value === 1) return true;
  if (value === "false" || value === "0" || value === 0) return false;
  throw new ActionError(`${label} must be true or false.`);
}

async function saveSettings(body: Body): Promise<Record<string, unknown>> {
  const input = asRecord(body.settings, "settings");
  const updates = new Map<string, string>();

  for (const [key, raw] of Object.entries(input)) {
    const numeric = NUMERIC_SETTINGS[key];
    if (numeric) {
      const number = Number(raw);
      if (!Number.isFinite(number) || number < numeric.min || number > numeric.max) {
        throw new ActionError(`${key} must be between ${numeric.min} and ${numeric.max}.`);
      }
      const value = numeric.integer ? Math.round(number) : number;
      updates.set(key, String(value));
      continue;
    }
    if (BOOLEAN_SETTINGS.has(key)) {
      updates.set(key, booleanValue(raw, key) ? "true" : "false");
      continue;
    }
    if (key in TEXT_SETTINGS) {
      if (typeof raw !== "string") throw new ActionError(`${key} must be text.`);
      updates.set(key, raw.trim().slice(0, TEXT_SETTINGS[key]));
      continue;
    }
    if (key === "qualification_mode") {
      if (raw !== "no_website" && raw !== "any_legitimate") {
        throw new ActionError("qualification_mode must be no_website or any_legitimate.");
      }
      updates.set(key, raw);
      continue;
    }
    if (key === "discovery_regions") {
      const regions = stringListSetting(raw, "discovery_regions", 40);
      const invalid = regions.filter((region) => !(REGIONS as readonly string[]).includes(region));
      if (invalid.length > 0) throw new ActionError(`Unknown discovery region(s): ${invalid.join(", ")}.`);
      updates.set(key, JSON.stringify(regions));
      continue;
    }
    if (key === "discovery_country_codes") {
      const rawCodes = stringListSetting(raw, "discovery_country_codes", 60);
      const codes = rawCodes.map((value) => {
        const country = findCountry(value);
        if (!country) throw new ActionError(`Unsupported country in discovery_country_codes: ${value}.`);
        return country.code;
      });
      updates.set(key, JSON.stringify([...new Set(codes)]));
      continue;
    }
    if (key === "discovery_industries") {
      const industries = stringListSetting(raw, "discovery_industries", 80);
      updates.set(key, JSON.stringify(industries));
      continue;
    }
  }

  const current = await getAllSettings();
  const daily = Number(updates.get("daily_send_limit") ?? current.daily_send_limit ?? "15");
  const maxDaily = Number(updates.get("max_daily_send_limit") ?? current.max_daily_send_limit ?? "50");
  if (daily > maxDaily) {
    throw new ActionError("Daily send limit cannot exceed the maximum daily send limit.");
  }
  const ramp = Number(updates.get("ramp_current_limit") ?? current.ramp_current_limit ?? String(daily));
  if (ramp > daily) {
    updates.set("ramp_current_limit", String(daily));
  }

  for (const [key, value] of updates) {
    await setSetting(key, value);
  }
  if (updates.has("daily_send_limit") || updates.has("max_daily_send_limit")) {
    if (!updates.has("ramp_current_limit")) {
      const rampNow = Number(await getSettingValue("ramp_current_limit", String(daily)));
      if (rampNow > daily) await setSetting("ramp_current_limit", String(daily));
    }
  }
  return { settings: await getAllSettings(), updated: [...updates.keys()] };
}

async function getSettingValue(key: string, fallback: string): Promise<string> {
  const settings = await getAllSettings();
  return settings[key] ?? fallback;
}

interface TemplateInput {
  id?: string;
  name?: string;
  subject?: string;
  body?: string;
}

async function saveTemplate(body: Body): Promise<Record<string, unknown>> {
  const input = asRecord(body.template, "template");
  const templateId = typeof input.templateId === "string" ? input.templateId.trim() : "";
  const name = text(input, "name", "Template name", { required: true, max: 120 });
  const subject = text(input, "subject", "Subject", { required: true, max: 300 });
  const bodyText = text(input, "bodyText", "Body", { required: true, max: 20_000 });
  const now = nowIso();

  if (templateId) {
    const existing = await query<{ id: string }>("SELECT id FROM email_templates WHERE id = ? LIMIT 1", [templateId]);
    if (!existing[0]) throw new ActionError("Template not found.", 404);
    await run(
      "UPDATE email_templates SET name = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?",
      [name, subject, bodyText, now, templateId],
    );
    return { template: await getTemplate(templateId) };
  }
  const id = `tpl_${randomUUID().slice(0, 8)}`;
  await run(
    `INSERT INTO email_templates (id, name, subject, body, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    [id, name, subject, bodyText, now, now],
  );
  return { template: await getTemplate(id) };
}

async function getTemplate(id: string): Promise<TemplateInput> {
  const rows = await query<TemplateInput>(
    "SELECT id, name, subject, body, active FROM email_templates WHERE id = ? LIMIT 1",
    [id],
  );
  const row = rows[0];
  if (!row) throw new ActionError("Template not found.", 404);
  return row;
}

async function toggleTemplate(body: Body): Promise<Record<string, unknown>> {
  const templateId = text(body, "templateId", "Template", { required: true });
  const rows = await query<{ id: string; active: number }>(
    "SELECT id, active FROM email_templates WHERE id = ? LIMIT 1",
    [templateId],
  );
  const template = rows[0];
  if (!template) throw new ActionError("Template not found.", 404);
  if (template.active) {
    const active = await query<{ n: number }>("SELECT COUNT(*) AS n FROM email_templates WHERE active = 1");
    if (Number(active[0]?.n ?? 0) <= 1) {
      throw new ActionError("At least one template must remain active.");
    }
  }
  await run("UPDATE email_templates SET active = ?, updated_at = ? WHERE id = ?", [
    template.active ? 0 : 1,
    nowIso(),
    templateId,
  ]);
  return { template: await getTemplate(templateId) };
}

async function deleteTemplate(body: Body): Promise<Record<string, unknown>> {
  const templateId = text(body, "templateId", "Template", { required: true });
  const used = await query<{ id: string }>("SELECT id FROM campaigns WHERE template_id = ? LIMIT 1", [templateId]);
  if (used[0]) throw new ActionError("Template is used by a campaign. Point that campaign at another template first.");
  const deleted = await run("DELETE FROM email_templates WHERE id = ?", [templateId]);
  if (deleted === 0) throw new ActionError("Template not found.", 404);
  return { deleted: true, templateId };
}

async function saveCampaign(body: Body): Promise<Record<string, unknown>> {
  const campaignId = text(body, "campaignId", "Campaign", { required: false });
  const name = text(body, "name", "Campaign name", { required: true, max: 120 });
  const description = text(body, "description", "Description", { required: false, max: 300 }) || null;
  const templateId = text(body, "templateId", "Template", { required: true });
  const statusRaw = text(body, "status", "Status", { required: false }) || "active";
  if (!["active", "paused"].includes(statusRaw)) throw new ActionError("Campaign status must be active or paused.");
  const template = await query<{ id: string }>("SELECT id FROM email_templates WHERE id = ? LIMIT 1", [templateId]);
  if (!template[0]) throw new ActionError("Template not found.", 404);
  const rawLimit = body.dailyLimit;
  let dailyLimit: number | null = null;
  if (rawLimit !== null && rawLimit !== undefined && rawLimit !== "") {
    const parsed = Number(rawLimit);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 50) {
      throw new ActionError("Campaign daily limit must be between 1 and 50, or blank for the global limit.");
    }
    dailyLimit = Math.round(parsed);
  }
  const now = nowIso();
  const qualificationModeRaw = text(body, "qualificationMode", "Qualification mode", { required: false });
  if (qualificationModeRaw && !["no_website", "any_legitimate"].includes(qualificationModeRaw)) {
    throw new ActionError("Qualification mode must be no_website or any_legitimate.");
  }

  if (campaignId) {
    const existing = await query<{ id: string; qualification_mode: string }>(
      "SELECT id, qualification_mode FROM campaigns WHERE id = ? LIMIT 1",
      [campaignId],
    );
    if (!existing[0]) throw new ActionError("Campaign not found.", 404);
    const qualificationMode = qualificationModeRaw || existing[0].qualification_mode || "no_website";
    await run(
      `UPDATE campaigns
       SET name = ?, description = ?, status = ?, template_id = ?, daily_limit = ?,
           qualification_mode = ?, updated_at = ?
       WHERE id = ?`,
      [name, description, statusRaw, templateId, dailyLimit, qualificationMode, now, campaignId],
    );
    return { campaign: await getCampaign(campaignId) };
  }
  const qualificationMode = qualificationModeRaw || (await getQualificationMode());
  const id = `camp_${randomUUID().slice(0, 8)}`;
  await run(
    `INSERT INTO campaigns (id, name, description, status, template_id, daily_limit, qualification_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, name, description, statusRaw, templateId, dailyLimit, qualificationMode, now, now],
  );
  return { campaign: await getCampaign(id) };
}

async function getCampaign(id: string): Promise<Record<string, unknown>> {
  const rows = await query<Record<string, unknown>>("SELECT * FROM campaigns WHERE id = ? LIMIT 1", [id]);
  if (!rows[0]) throw new ActionError("Campaign not found.", 404);
  return rows[0];
}

async function setCampaignStatus(body: Body): Promise<Record<string, unknown>> {
  const campaignId = text(body, "campaignId", "Campaign", { required: true });
  const status = text(body, "status", "Status", { required: true });
  if (!["active", "paused"].includes(status)) throw new ActionError("Campaign status must be active or paused.");
  const changed = await run("UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?", [
    status,
    nowIso(),
    campaignId,
  ]);
  if (changed === 0) throw new ActionError("Campaign not found.", 404);
  return { campaign: await getCampaign(campaignId) };
}

async function addSuppression(body: Body): Promise<Record<string, unknown>> {
  const email = text(body, "email", "Email", { required: true, max: 254 });
  const reasonInput = text(body, "reason", "Reason", { required: false }) || "manual";
  if (!["manual", "complaint", "unsubscribe"].includes(reasonInput)) {
    throw new ActionError("Reason must be manual, complaint or unsubscribe.");
  }
  const businessKey = optionalString(body, "businessKey");
  const note = optionalString(body, "note");
  try {
    const result = await suppressEmail({
      email,
      reason: reasonInput as "manual" | "complaint" | "unsubscribe",
      businessKey,
      source: "admin",
      note,
      optOut: reasonInput === "unsubscribe",
    });
    return { suppression: result };
  } catch (error) {
    throw new ActionError(error instanceof Error ? error.message : "Could not add suppression.");
  }
}

async function triggerJob(body: Body): Promise<ActionResult> {
  const typeInput = text(body, "type", "Job type", { required: true });
  if (typeInput === "daily_workflow") {
    const { job, created } = await ensureDailyWorkflow(dayKey(), "admin");
    return { result: { job, created, deduped: !created }, processQueue: true };
  }
  if (typeInput === "automation_cycle") {
    const { job, created, cycleKey } = await ensureAutomationCycle("admin");
    return { result: { job, created, deduped: !created, cycleKey }, processQueue: true };
  }
  if (!(PIPELINE_JOB_TYPES as readonly string[]).includes(typeInput)) {
    throw new ActionError(`Unknown job type: ${typeInput}`);
  }
  const type = typeInput as PipelineJobType;
  const active = await findActiveJob(type);
  if (active) {
    if (active.status === "paused") {
      const resumed = await resumeJob(active.id);
      await syncBulkRunStatusForJob(active, "pending");
      return { result: { job: resumed ?? active, created: false, deduped: true, resumed: true }, processQueue: true };
    }
    return { result: { job: active, created: false, deduped: true }, processQueue: true };
  }
  const { job, created } = await enqueueJob({
    type,
    payload: { day: dayKey(), manual: true, source: "admin" },
    priority: type === "gmail_send" ? 4 : 3,
    maxAttempts: 2,
  });
  return { result: { job, created, deduped: !created }, processQueue: true };
}

async function syncBulkRunStatusForJob(job: JobRow, status: "pending" | "paused" | "cancelled"): Promise<void> {
  if (job.type !== "discovery") return;
  const payload = parseJson<{ mode?: string; runId?: string }>(job.payload, {});
  if (payload.mode !== "bulk" || !payload.runId) return;
  await setBulkRunStatus(payload.runId, status, status === "cancelled" ? { finishedAt: nowIso() } : {});
}

async function ensureCampaignGenerationJob(source: string): Promise<{ job: JobRow; created: boolean }> {
  const active = await findActiveJob("campaign_generation");
  if (active) return { job: active, created: false };
  return enqueueJob({
    type: "campaign_generation",
    payload: { day: dayKey(), manual: true, source },
    priority: 3,
    maxAttempts: 2,
  });
}

async function startBulkDiscovery(body: Body): Promise<ActionResult> {
  const activeRun = await getActiveBulkRun();
  if (activeRun) {
    return { result: { run: activeRun, deduped: true, message: "A bulk discovery run is already active." }, processQueue: false };
  }
  try {
    const normalized = normalizeBulkInput({
      country: text(body, "country", "Country", { required: true, max: 80 }),
      city: text(body, "city", "City", { required: false, max: 100 }) || null,
      industry: text(body, "industry", "Industry", { required: false, max: 120 }) || null,
      target: Number(body.target ?? 20000),
      source: (text(body, "source", "Source", { required: false }) || "auto") as BulkSource,
    });
    const run = await createBulkDiscoveryRun(normalized);
    const { job } = await enqueueJob({
      type: "discovery",
      payload: {
        mode: "bulk",
        runId: run.id,
        country: run.country,
        countryCode: run.country_code,
        city: run.city,
        industry: run.industry,
        target: run.target,
        source: run.source,
      },
      priority: 2,
      maxAttempts: 3,
    });
    await attachBulkRunJob(run.id, job.id);
    const updated = (await query<Record<string, unknown>>("SELECT * FROM discovery_runs WHERE id = ? LIMIT 1", [run.id]))[0] ?? run;
    return { result: { run: updated, job, created: true }, processQueue: true };
  } catch (error) {
    if (error instanceof ActionError) throw error;
    throw new ActionError(error instanceof Error ? error.message : "Could not start bulk discovery.");
  }
}

export async function runAdminAction(actionRaw: unknown, body: Body): Promise<ActionResult> {
  const action = typeof actionRaw === "string" ? actionRaw : "";
  switch (action) {
    case "pause": {
      const reason = text(body, "reason", "Reason", { required: false, max: 300 });
      await pauseAutomation(reason || "Paused manually by owner", "admin");
      return { result: { automation: await getAutomationState() }, processQueue: false };
    }
    case "resume": {
      await resumeAutomation("admin");
      return { result: { automation: await getAutomationState() }, processQueue: false };
    }
    case "save_settings":
      return { result: await saveSettings(body), processQueue: false };
    case "test_gmail": {
      const input: SmtpCredentialInput = {
        email: body.email,
        appPassword: body.appPassword,
        port: body.port,
      };
      const hasEntered = Boolean(
        (typeof body.email === "string" && body.email.trim()) ||
          (typeof body.appPassword === "string" && body.appPassword.trim()),
      );
      const test = await testGmailConnectivity(hasEntered ? input : undefined);
      return {
        result: { gmailTest: test, gmail: await getGmailPublicStatus() },
        processQueue: false,
      };
    }
    case "save_gmail_credentials": {
      try {
        const status = await saveGmailCredentials({
          email: body.email,
          appPassword: body.appPassword,
          port: body.port,
        });
        return { result: { gmail: status, saved: true }, processQueue: false };
      } catch (error) {
        if (error instanceof GmailError) {
          throw new ActionError(error.message, error.kind === "config" ? 400 : 502);
        }
        throw error;
      }
    }
    case "send_test_email": {
      try {
        const testEmail = await sendTestEmail();
        return {
          result: { testEmail, gmail: await getGmailPublicStatus() },
          processQueue: false,
        };
      } catch (error) {
        if (error instanceof GmailError) {
          throw new ActionError(error.message, error.kind === "config" ? 400 : 502);
        }
        throw error;
      }
    }
    case "disconnect_gmail": {
      await disconnectGmail();
      return {
        result: { disconnected: true, gmail: await getGmailPublicStatus() },
        processQueue: false,
      };
    }
    case "start_bulk_discovery":
      return startBulkDiscovery(body);
    case "pause_job": {
      const jobId = text(body, "jobId", "Job", { required: true });
      const job = await pauseJob(jobId);
      if (!job) throw new ActionError("Only pending or running jobs can be paused.", 404);
      await syncBulkRunStatusForJob(job, "paused");
      return { result: { job }, processQueue: false };
    }
    case "resume_job": {
      const jobId = text(body, "jobId", "Job", { required: true });
      const existing = await query<JobRow>("SELECT * FROM jobs WHERE id = ? LIMIT 1", [jobId]);
      if (!existing[0]) throw new ActionError("Job not found.", 404);
      const job = await resumeJob(jobId);
      if (!job) throw new ActionError("Only paused jobs can be resumed.", 404);
      await syncBulkRunStatusForJob(existing[0], "pending");
      return { result: { job }, processQueue: true };
    }
    case "cancel_job": {
      const jobId = text(body, "jobId", "Job", { required: true });
      const existing = await query<JobRow>("SELECT * FROM jobs WHERE id = ? LIMIT 1", [jobId]);
      if (!existing[0]) throw new ActionError("Job not found.", 404);
      const job = await cancelJob(jobId);
      if (!job) throw new ActionError("Only pending, running or paused jobs can be cancelled.", 404);
      await syncBulkRunStatusForJob(existing[0], "cancelled");
      return { result: { job }, processQueue: false };
    }
    case "save_ai_settings": {
      try {
        const saved = await saveAiCampaignSettings({
          provider: body.provider,
          model: body.model,
          apiKey: body.apiKey,
          baseUrl: body.baseUrl,
          clearApiKey: body.clearApiKey,
          autopilot: body.autopilot,
          targetCountry: body.targetCountry,
          targetCity: body.targetCity,
          targetIndustry: body.targetIndustry,
          notes: body.notes,
          campaignGoal: body.campaignGoal,
          campaignConstraints: body.campaignConstraints,
        });
        let job: JobRow | null = null;
        if (saved.autopilot) {
          const ensured = await ensureCampaignGenerationJob("autopilot");
          job = ensured.job;
        }
        return {
          result: { ...saved, job },
          processQueue: saved.autopilot || saved.approvedTodayDraft,
        };
      } catch (error) {
        if (error instanceof ActionError) throw error;
        throw new ActionError(error instanceof Error ? error.message : "Could not save AI settings.");
      }
    }
    case "generate_ai_campaign": {
      try {
        const generated = await generateAiCampaign({ day: dayKey(), actor: "admin" });
        let job: JobRow | null = null;
        if (generated.campaign.status === "active") {
          const ensured = await ensureCampaignGenerationJob("admin_generate");
          job = ensured.job;
        }
        return {
          result: {
            campaign: generated.campaign,
            template: generated.template,
            created: generated.created,
            refreshed: generated.refreshed,
            warning: generated.warning,
            autopilot: await isAiAutopilotEnabled(),
            job,
          },
          processQueue: generated.campaign.status === "active",
        };
      } catch (error) {
        throw new ActionError(error instanceof Error ? error.message : "Could not generate AI campaign.");
      }
    }
    case "regenerate_ai_campaign": {
      const campaignId = text(body, "campaignId", "Campaign", { required: true });
      try {
        const generated = await regenerateAiCampaign(campaignId, "admin");
        let job: JobRow | null = null;
        if (generated.campaign.status === "active") {
          const ensured = await ensureCampaignGenerationJob("admin_regenerate");
          job = ensured.job;
        }
        return {
          result: {
            campaign: generated.campaign,
            template: generated.template,
            refreshed: true,
            warning: generated.warning,
            job,
          },
          processQueue: generated.campaign.status === "active",
        };
      } catch (error) {
        throw new ActionError(error instanceof Error ? error.message : "Could not regenerate template.", 404);
      }
    }
    case "approve_ai_campaign": {
      const campaignId = text(body, "campaignId", "Campaign", { required: true });
      try {
        const campaign = await approveAiCampaign(campaignId, "admin");
        const ensured = await ensureCampaignGenerationJob("approval");
        return { result: { campaign, job: ensured.job }, processQueue: true };
      } catch (error) {
        throw new ActionError(error instanceof Error ? error.message : "Could not approve campaign.", 404);
      }
    }
    case "set_ai_campaign_status": {
      const campaignId = text(body, "campaignId", "Campaign", { required: true });
      const statusRaw = text(body, "status", "Status", { required: true });
      if (statusRaw !== "active" && statusRaw !== "paused") {
        throw new ActionError("Status must be active or paused.");
      }
      try {
        const campaign = await setAiCampaignStatus(campaignId, statusRaw);
        let job: JobRow | null = null;
        if (statusRaw === "active") {
          const ensured = await ensureCampaignGenerationJob("resume_ai_campaign");
          job = ensured.job;
        }
        return { result: { campaign, job }, processQueue: statusRaw === "active" };
      } catch (error) {
        throw new ActionError(error instanceof Error ? error.message : "Could not update campaign status.", 404);
      }
    }
    case "preview_ai_campaign": {
      const campaignId = text(body, "campaignId", "Campaign", { required: false }) || null;
      return { result: { preview: await getAiCampaignPreview(campaignId) }, processQueue: false };
    }
    case "save_template":
      return { result: await saveTemplate(body), processQueue: false };
    case "toggle_template":
      return { result: await toggleTemplate(body), processQueue: false };
    case "delete_template":
      return { result: await deleteTemplate(body), processQueue: false };
    case "save_campaign":
      return { result: await saveCampaign(body), processQueue: false };
    case "set_campaign_status":
      return { result: await setCampaignStatus(body), processQueue: false };
    case "add_suppression":
      return { result: await addSuppression(body), processQueue: false };
    case "mark_notifications_read": {
      const rawIds = Array.isArray(body.ids) ? body.ids : undefined;
      const ids = rawIds?.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      return { result: { updated: await markNotificationsRead(ids) }, processQueue: false };
    }
    case "trigger_job":
      return triggerJob(body);
    case "retry_job": {
      const jobId = text(body, "jobId", "Job", { required: true });
      const job = await resetJobForRetry(jobId);
      if (!job) throw new ActionError("Only failed jobs can be retried.", 404);
      return { result: { job }, processQueue: true };
    }
    case "run_worker":
      return { result: { accepted: true, message: "Worker pass scheduled after this response." }, processQueue: true };
    default:
      throw new ActionError("Unknown admin action.");
  }
}
