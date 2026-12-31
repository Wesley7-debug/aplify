import { randomUUID } from "node:crypto";
import { getAllSettings, nowIso, query, run, setSetting } from "@/lib/db";
import { dayKey, getAutomationState, pauseAutomation, resumeAutomation } from "@/lib/automation";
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
  enqueueJob,
  findActiveJob,
  resetJobForRetry,
  type PipelineJobType,
} from "@/lib/worker";
import { ensureDailyWorkflow } from "@/lib/workflow";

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
};

const BOOLEAN_SETTINGS = new Set(["send_ramp_enabled", "verification_smtp_enabled"]);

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
    if (key === "sender_name") {
      if (typeof raw !== "string") throw new ActionError("sender_name must be text.");
      updates.set(key, raw.trim().slice(0, 100));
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

  if (campaignId) {
    const existing = await query<{ id: string }>("SELECT id FROM campaigns WHERE id = ? LIMIT 1", [campaignId]);
    if (!existing[0]) throw new ActionError("Campaign not found.", 404);
    await run(
      `UPDATE campaigns
       SET name = ?, description = ?, status = ?, template_id = ?, daily_limit = ?, updated_at = ?
       WHERE id = ?`,
      [name, description, statusRaw, templateId, dailyLimit, now, campaignId],
    );
    return { campaign: await getCampaign(campaignId) };
  }
  const id = `camp_${randomUUID().slice(0, 8)}`;
  await run(
    `INSERT INTO campaigns (id, name, description, status, template_id, daily_limit, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, name, description, statusRaw, templateId, dailyLimit, now, now],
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
  if (!(PIPELINE_JOB_TYPES as readonly string[]).includes(typeInput)) {
    throw new ActionError(`Unknown job type: ${typeInput}`);
  }
  const type = typeInput as PipelineJobType;
  const active = await findActiveJob(type);
  if (active) {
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
