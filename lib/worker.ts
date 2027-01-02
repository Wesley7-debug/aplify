import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  closeDb,
  getNumberSetting,
  getSetting,
  nowIso,
  parseJson,
  query,
  run,
  setSetting,
} from "@/lib/db";
import { dayKey, isAutomationPaused, recordSystemEvent, updateSendingRamp } from "@/lib/automation";
import { runCleanup } from "@/lib/cleanup";
import { sendDueMessages } from "@/lib/campaigns";
import { generateAiCampaignAndMessages, isAiAutopilotEnabled } from "@/lib/ai-campaigns";
import { GmailError } from "@/lib/gmail";
import { syncGmailAndSafety } from "@/lib/campaigns";
import { loadDiscoveryCursor, runDailyDiscovery } from "@/lib/discovery/osm";
import { runDailyOvertureDiscovery } from "@/lib/discovery/overture";
import { runBulkDiscoveryJob } from "@/lib/discovery/bulk";
import { qualifyPendingWebsites } from "@/lib/qualify";
import { processVerificationQueue } from "@/lib/verification/queue";
import { enrichPendingBusinesses } from "@/lib/discovery/enrichment";
import { reverifyStaleLeads } from "@/lib/verification/reverify";
import { promoteMxVerifiedScreenedLeads, screenPendingWithProvider } from "@/lib/verification/screen";
import { runDeliverabilityCheck } from "@/lib/deliverability";
import {
  currentCycleKey,
  getDiscoveryFilters,
  getQualificationMode,
  getVerificationProviderName,
  isDiscoveryEnabled,
  isSendingEnabled,
  recordCycleState,
} from "@/lib/autonomy";
import { notify } from "@/lib/notifications";

/**
 * Persistent job queue + worker.
 *
 * Every unit of background work (daily discovery, website qualification,
 * two-stage email verification, campaign generation, Gmail sending/sync and
 * cleanup) is a row in `jobs`. Cron endpoints only enqueue/resume jobs; this
 * worker claims them with leases, retries transient failures with backoff,
 * checkpoints progress and is safe to run from multiple processes.
 */

export type JobStatus = "pending" | "running" | "paused" | "completed" | "failed" | "cancelled";

export interface JobRow {
  id: string;
  type: string;
  dedupe_key: string | null;
  status: JobStatus;
  priority: number;
  payload: string | null;
  cursor: string | null;
  progress: string | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  run_after: string;
  lease_until: string | null;
  locked_by: string | null;
  parent_id: string | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
}

export type JobLog = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

export const PIPELINE_JOB_TYPES = [
  "discovery",
  "website_qualification",
  "website_enrichment",
  "verification",
  "lead_reverification",
  "deliverability_check",
  "campaign_generation",
  "gmail_send",
  "gmail_sync",
  "cleanup",
] as const;

export type PipelineJobType = (typeof PIPELINE_JOB_TYPES)[number];

const LEASE_MS = 5 * 60 * 1000;

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export interface EnqueueJobInput {
  type: string;
  dedupeKey?: string | null;
  payload?: Record<string, unknown> | null;
  priority?: number;
  maxAttempts?: number;
  runAfter?: string;
  parentId?: string | null;
  cursor?: string | null;
}

export async function getJob(id: string): Promise<JobRow | null> {
  const rows = await query<JobRow>("SELECT * FROM jobs WHERE id = ? LIMIT 1", [id]);
  return rows[0] ?? null;
}

/**
 * Insert a job. When `dedupeKey` is provided, a duplicate call (including a
 * repeated cron ping after completion) returns the existing row unchanged and
 * never restarts completed work.
 */
export async function enqueueJob(input: EnqueueJobInput): Promise<{ job: JobRow; created: boolean }> {
  const id = newId("job");
  const now = nowIso();
  const dedupeKey = input.dedupeKey?.trim() || null;
  const payload = input.payload ? JSON.stringify(input.payload) : null;
  const inserted = await run(
    `INSERT OR IGNORE INTO jobs
      (id, type, dedupe_key, status, priority, payload, cursor, progress, attempts, max_attempts,
       last_error, run_after, parent_id, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, NULL, 0, ?, NULL, ?, ?, ?, ?)`,
    [
      id,
      input.type,
      dedupeKey,
      Math.round(input.priority ?? 5),
      payload,
      input.cursor ?? null,
      Math.max(1, Math.round(input.maxAttempts ?? 3)),
      input.runAfter ?? now,
      input.parentId ?? null,
      now,
      now,
    ],
  );
  if (inserted > 0) {
    const job = await getJob(id);
    if (job) return { job, created: true };
  }
  if (dedupeKey) {
    const rows = await query<JobRow>("SELECT * FROM jobs WHERE dedupe_key = ? LIMIT 1", [dedupeKey]);
    if (rows[0]) return { job: rows[0], created: false };
  }
  throw new Error("Could not enqueue job.");
}

export async function findActiveJob(type: string): Promise<JobRow | null> {
  const rows = await query<JobRow>(
    `SELECT * FROM jobs WHERE type = ? AND status IN ('pending', 'running', 'paused')
     ORDER BY created_at ASC LIMIT 1`,
    [type],
  );
  return rows[0] ?? null;
}

export async function logJobEvent(
  jobId: string | null,
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
): Promise<void> {
  await run(
    "INSERT INTO job_events (job_id, level, message, data, created_at) VALUES (?, ?, ?, ?, ?)",
    [jobId, level, message.slice(0, 500), data ? JSON.stringify(data).slice(0, 2000) : null, nowIso()],
  );
}

export async function resetJobForRetry(jobId: string): Promise<JobRow | null> {
  const now = nowIso();
  const changed = await run(
    `UPDATE jobs
     SET status = 'pending', attempts = 0, run_after = ?, last_error = NULL,
         finished_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND status = 'failed'`,
    [now, now, jobId],
  );
  if (changed === 0) return null;
  await logJobEvent(jobId, "info", "Job retry requested from admin");
  return getJob(jobId);
}

export async function pauseJob(jobId: string): Promise<JobRow | null> {
  const job = await getJob(jobId);
  if (!job || !["pending", "running"].includes(job.status)) return null;
  const now = nowIso();
  const changed = await run(
    `UPDATE jobs
     SET status = 'paused', attempts = CASE WHEN status = 'running' AND attempts > 0 THEN attempts - 1 ELSE attempts END,
         locked_by = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND status IN ('pending', 'running')`,
    [now, jobId],
  );
  if (changed === 0) return null;
  await logJobEvent(jobId, "info", "Job paused from admin");
  return getJob(jobId);
}

export async function resumeJob(jobId: string): Promise<JobRow | null> {
  const now = nowIso();
  const changed = await run(
    `UPDATE jobs
     SET status = 'pending', attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
         run_after = ?, last_error = NULL, finished_at = NULL,
         locked_by = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND status = 'paused'`,
    [now, now, jobId],
  );
  if (changed === 0) return null;
  await logJobEvent(jobId, "info", "Job resumed from admin");
  return getJob(jobId);
}

export async function cancelJob(jobId: string): Promise<JobRow | null> {
  const now = nowIso();
  const changed = await run(
    `UPDATE jobs
     SET status = 'cancelled', locked_by = NULL, lease_until = NULL,
         finished_at = ?, updated_at = ?
     WHERE id = ? AND status IN ('pending', 'running', 'paused')`,
    [now, now, jobId],
  );
  if (changed === 0) return null;
  await logJobEvent(jobId, "info", "Job cancelled from admin");
  return getJob(jobId);
}

/** Look for an active job of the same type first, then use the daily dedupe key. */
export async function enqueueDailyChild(input: {
  type: PipelineJobType;
  day: string;
  priority: number;
  maxAttempts?: number;
  parentId?: string | null;
}): Promise<{ job: JobRow; created: boolean }> {
  const active = await findActiveJob(input.type);
  if (active) return { job: active, created: false };
  return enqueueJob({
    type: input.type,
    dedupeKey: `daily:${input.day}:${input.type}`,
    payload: { day: input.day },
    priority: input.priority,
    maxAttempts: input.maxAttempts ?? 3,
    parentId: input.parentId ?? null,
  });
}

// ── Job handlers ────────────────────────────────────────────────────────────

export interface JobContext {
  job: JobRow;
  workerId: string;
  deadline: number;
  log: JobLog;
  checkpoint: (patch: { cursor?: string | null; progress?: Record<string, unknown> | null }) => Promise<void>;
  /** Current persisted job state; lets long-running handlers stop promptly on pause/cancel. */
  control: () => Promise<"running" | "paused" | "cancelled" | "other">;
}

type HandlerOutcome =
  | { complete: true; summary?: unknown }
  | { rescheduleInMs: number; summary?: unknown };

type JobHandler = (ctx: JobContext) => Promise<HandlerOutcome>;

function cycleDeadline(ctx: JobContext): number {
  const payload = parseJson<{ windowEndsAt?: string }>(ctx.job.payload, {});
  const windowEnd = payload.windowEndsAt ? Date.parse(payload.windowEndsAt) : Number.NaN;
  if (!Number.isFinite(windowEnd)) return ctx.deadline;
  return Math.max(Date.now() + 1_000, Math.min(ctx.deadline, windowEnd));
}

function cycleWindowEnded(ctx: JobContext): boolean {
  const payload = parseJson<{ windowEndsAt?: string }>(ctx.job.payload, {});
  const windowEnd = payload.windowEndsAt ? Date.parse(payload.windowEndsAt) : Number.NaN;
  return Number.isFinite(windowEnd) && Date.now() >= windowEnd;
}

async function handleDiscovery(ctx: JobContext): Promise<HandlerOutcome> {
  const payload = parseJson<{ day?: string; mode?: string; runId?: string; windowEndsAt?: string }>(
    ctx.job.payload,
    {},
  );
  if (payload.mode !== "bulk" && !(await isDiscoveryEnabled())) {
    ctx.log("info", "Discovery skipped because discovery is disabled in automation settings.");
    return { complete: true, summary: { skipped: true, reason: "discovery_disabled" } };
  }
  if (payload.mode === "bulk") {
    const bulk = await runBulkDiscoveryJob(
      {
        jobId: ctx.job.id,
        deadline: ctx.deadline,
        log: ctx.log,
        checkpoint: ctx.checkpoint,
        control: ctx.control,
      },
      payload,
    );
    if (bulk.complete) return { complete: true, summary: bulk.summary };
    return { rescheduleInMs: bulk.rescheduleInMs ?? 1_000, summary: bulk.summary };
  }
  if (cycleWindowEnded(ctx)) {
    return { complete: true, summary: { day: payload.day || dayKey(), deferred: true, reason: "cycle_window_ended" } };
  }
  const day = payload.day || dayKey();
  const queryBudget = Math.max(1, Math.floor(await getNumberSetting("discovery_query_budget", 4)));
  const maxRecords = Math.max(1, Math.floor(await getNumberSetting("discovery_max_records", 120)));
  const cursor = await loadDiscoveryCursor(day);
  const deadline = cycleDeadline(ctx);
  const filters = await getDiscoveryFilters();
  const qualificationMode = await getQualificationMode();

  const osm = await runDailyDiscovery({
    jobId: ctx.job.id,
    cursor,
    deadline,
    queryBudget,
    maxRecords,
    places: filters.places,
    trades: filters.trades,
    saveCursor: async (next) => {
      await setSetting("discovery_rotation", JSON.stringify(next));
      await ctx.checkpoint({
        cursor: JSON.stringify(next),
        progress: { stage: "osm", queries: next.tileIndex, day },
      });
    },
    log: ctx.log,
    isStopped: async () => Date.now() >= deadline,
  });

  let overture: unknown = { skipped: true, reason: "Discovery time budget used by OSM." };
  if (Date.now() < deadline - 5_000) {
    try {
      overture = await runDailyOvertureDiscovery({
        jobId: ctx.job.id,
        day,
        deadline,
        maxRecords: Math.min(maxRecords, 150),
        countryCodes: filters.countryCodes,
        industries: filters.industries,
        includeWebsites: qualificationMode === "any_legitimate",
        log: ctx.log,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log("warn", `Overture discovery skipped: ${message}`);
      overture = { skipped: true, reason: message };
    }
  }
  const summary = { day, osm, overture };
  ctx.log("info", `Discovery finished: ${osm.ingested} ingested, ${osm.emailsStaged} emails staged`, {
    queries: osm.queries,
    errors: osm.errors,
  });
  return { complete: true, summary };
}

async function handleWebsiteQualification(ctx: JobContext): Promise<HandlerOutcome> {
  if (cycleWindowEnded(ctx)) {
    return { complete: true, summary: { deferred: true, reason: "cycle_window_ended" } };
  }
  const concurrency = Math.max(1, Math.min(6, Math.floor(await getNumberSetting("verification_concurrency", 4))));
  const totals = { processed: 0, hasWebsite: 0, noWebsite: 0, remaining: 0 };
  const deadline = cycleDeadline(ctx);

  while (Date.now() < deadline - 300) {
    const result = await qualifyPendingWebsites({
      limit: 300,
      deadline,
      concurrency: Math.min(concurrency, 6),
    });
    totals.processed += result.processed;
    totals.hasWebsite += result.hasWebsite;
    totals.noWebsite += result.noWebsite;
    totals.remaining = result.remaining;
    await ctx.checkpoint({ progress: { ...totals } });
    if (result.remaining === 0) break;
    if (result.processed === 0) {
      // Leave rows for a later pass instead of spinning on repeated failures.
      return { rescheduleInMs: 60_000, summary: totals };
    }
    if (Date.now() >= deadline - 300) break;
  }

  if (totals.remaining > 0) {
    if (cycleWindowEnded(ctx)) return { complete: true, summary: { ...totals, deferred: true } };
    return { rescheduleInMs: 1_500, summary: totals };
  }
  ctx.log("info", `Website qualification finished: ${totals.processed} checked, ${totals.remaining} remaining`, {
    hasWebsite: totals.hasWebsite,
    noWebsite: totals.noWebsite,
  });
  return { complete: true, summary: totals };
}

async function handleWebsiteEnrichment(ctx: JobContext): Promise<HandlerOutcome> {
  if ((await getQualificationMode()) !== "any_legitimate") {
    ctx.log("info", "Website contact-page enrichment skipped: qualification mode is no_website.");
    return { complete: true, summary: { skipped: true, reason: "qualification_mode_no_website" } };
  }
  if (cycleWindowEnded(ctx)) {
    return { complete: true, summary: { deferred: true, reason: "cycle_window_ended" } };
  }
  const deadline = cycleDeadline(ctx);
  const totals = { processed: 0, completed: 0, failed: 0, emailsStaged: 0, remaining: 0 };
  while (Date.now() < deadline - 300) {
    const batchSummary = await enrichPendingBusinesses({
      limit: 8,
      deadline,
      log: ctx.log,
    });
    totals.processed += batchSummary.processed;
    totals.completed += batchSummary.completed;
    totals.failed += batchSummary.failed;
    totals.emailsStaged += batchSummary.emailsStaged;
    totals.remaining = batchSummary.remaining;
    await ctx.checkpoint({ progress: { ...totals } });
    if (batchSummary.remaining === 0) break;
    if (batchSummary.processed === 0) {
      if (cycleWindowEnded(ctx)) return { complete: true, summary: { ...totals, deferred: true } };
      return { rescheduleInMs: 60_000, summary: totals };
    }
  }
  if (totals.remaining > 0) {
    if (cycleWindowEnded(ctx)) return { complete: true, summary: { ...totals, deferred: true } };
    return { rescheduleInMs: 1_500, summary: totals };
  }
  ctx.log("info", `Website contact enrichment finished: ${totals.emailsStaged} email(s) staged`, { ...totals });
  return { complete: true, summary: totals };
}

async function handleVerification(ctx: JobContext): Promise<HandlerOutcome> {
  if (cycleWindowEnded(ctx)) {
    return { complete: true, summary: { deferred: true, reason: "cycle_window_ended" } };
  }

  const providerName = await getVerificationProviderName();
  if (providerName !== "builtin") {
    const promoted = await promoteMxVerifiedScreenedLeads();
    if (promoted > 0) ctx.log("info", `Promoted ${promoted} sourced, MX-verified legacy leads to unconfirmed outreach.`);
    // Respect provider rate limits while retaining source-backed MX-valid
    // addresses as unconfirmed when the provider cannot check the inbox.
    const result = await screenPendingWithProvider({
      limit: 10,
      delayMs: 6_500,
      deadline: cycleDeadline(ctx),
      log: ctx.log,
    });
    await ctx.checkpoint({ progress: { stage: "provider_screening", provider: providerName, ...result } });
    if (result.remaining > 0 && !cycleWindowEnded(ctx)) {
      return { rescheduleInMs: 30_000, summary: { provider: providerName, ...result } };
    }
    return { complete: true, summary: { provider: providerName, ...result } };
  }

  const concurrency = Math.max(1, Math.min(16, Math.floor(await getNumberSetting("verification_concurrency", 4))));
  const deadline = cycleDeadline(ctx);
  const totals = { processed: 0, qualified: 0, rejected: 0, retried: 0, skipped: 0, remaining: 0 };

  const result = await processVerificationQueue({
    workerId: ctx.workerId,
    deadline,
    concurrency,
    maxRows: 1000,
    log: ctx.log,
    onProgress: (progress) => {
      totals.remaining = progress.remaining;
    },
  });
  totals.processed += result.processed;
  totals.qualified += result.qualified;
  totals.rejected += result.rejected;
  totals.retried += result.retried;
  totals.skipped += result.skipped;
  totals.remaining = result.remaining;
  await ctx.checkpoint({ progress: { ...totals } });
  ctx.log(
    "info",
    `Verification batch: ${result.qualified} qualified, ${result.rejected} rejected, ${result.retried} retried, ${result.remaining} remaining`,
    { ...totals },
  );

  if (totals.remaining > 0) {
    const now = nowIso();
    const rows = await query<{ next_at: string | null }>(
      `SELECT MIN(
         CASE
           WHEN (next_attempt_at IS NULL OR next_attempt_at <= ?)
            AND (locked_until IS NULL OR locked_until <= ?) THEN ?
           ELSE next_attempt_at
         END
       ) AS next_at
       FROM email_verification_queue
       WHERE final_status = 'pending'`,
      [now, now, now],
    );
    if (cycleWindowEnded(ctx)) return { complete: true, summary: { ...totals, deferred: true } };
    const nextAt = rows[0]?.next_at ? Date.parse(rows[0].next_at) : Number.NaN;
    let waitMs = Number.isFinite(nextAt) ? nextAt - Date.now() : 60_000;
    waitMs = Math.max(1_000, Math.min(waitMs, 30 * 60 * 1000));
    return { rescheduleInMs: waitMs, summary: totals };
  }
  return { complete: true, summary: totals };
}

async function handleLeadReverification(ctx: JobContext): Promise<HandlerOutcome> {
  if (cycleWindowEnded(ctx)) {
    return { complete: true, summary: { deferred: true, reason: "cycle_window_ended" } };
  }
  const deadline = cycleDeadline(ctx);
  const totals = { processed: 0, verified: 0, invalid: 0, retryable: 0, remaining: 0 };
  while (Date.now() < deadline - 300) {
    const batchSummary = await reverifyStaleLeads({
      limit: 25,
      deadline,
      log: ctx.log,
    });
    totals.processed += batchSummary.processed;
    totals.verified += batchSummary.verified;
    totals.invalid += batchSummary.invalid;
    totals.retryable += batchSummary.retryable;
    totals.remaining = batchSummary.remaining;
    await ctx.checkpoint({ progress: { ...totals } });
    if (batchSummary.remaining === 0) break;
    if (batchSummary.verified + batchSummary.invalid === 0) break;
  }
  if (totals.remaining > 0) {
    if (cycleWindowEnded(ctx)) return { complete: true, summary: { ...totals, deferred: true } };
    return { rescheduleInMs: 5 * 60 * 1000, summary: totals };
  }
  ctx.log("info", `Lead re-verification finished: ${totals.verified} refreshed, ${totals.invalid} invalidated`, {
    ...totals,
  });
  return { complete: true, summary: totals };
}

async function handleDeliverabilityCheck(ctx: JobContext): Promise<HandlerOutcome> {
  const health = await runDeliverabilityCheck({ log: ctx.log });
  await ctx.checkpoint({ progress: { ...health } });
  return { complete: true, summary: health };
}

async function handleCampaignGeneration(ctx: JobContext): Promise<HandlerOutcome> {
  if (await isAutomationPaused()) {
    const reason = (await getSetting("safety_hold_reason", "")) || "Automation is paused.";
    ctx.log("warn", "Campaign generation skipped because automation is paused.", { reason });
    return { complete: true, summary: { generated: 0, skipped: 0, paused: true, reason } };
  }
  const payload = parseJson<{ day?: string; source?: string; cycleKey?: string }>(ctx.job.payload, {});
  const day = payload.day || dayKey();
  const autopilot = await isAiAutopilotEnabled().catch(() => false);
  const actor = payload.source === "admin" ? "admin" : autopilot || payload.source === "autopilot" || payload.cycleKey ? "autopilot" : undefined;
  const result = await generateAiCampaignAndMessages({ day, actor, log: ctx.log });
  const summary = { ...result.messages, aiCampaign: result.ai };
  await ctx.checkpoint({ progress: { ...summary } });
  return { complete: true, summary };
}

async function handleGmailSend(ctx: JobContext): Promise<HandlerOutcome> {
  if (cycleWindowEnded(ctx)) {
    return { complete: true, summary: { deferred: true, reason: "cycle_window_ended" } };
  }
  const summary = await sendDueMessages({ deadline: cycleDeadline(ctx), log: ctx.log });
  await ctx.checkpoint({ progress: { ...summary } });
  if (summary.paused || summary.reason === "Gmail is not connected.") {
    ctx.log("info", `Send job finished without sending: ${summary.reason ?? "paused"}`, { ...summary });
    return { complete: true, summary };
  }
  if (summary.reason && /hourly sending limit/i.test(summary.reason)) {
    return { rescheduleInMs: 5 * 60 * 1000, summary };
  }
  if (summary.remainingToday > 0 && !cycleWindowEnded(ctx)) {
    const now = nowIso();
    const due = await query<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM outreach_messages m
       JOIN campaigns c ON c.id = m.campaign_id
       WHERE m.status IN ('queued', 'retry')
         AND c.status = 'active'
         AND m.scheduled_at <= ?
         AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)`,
      [now, now],
    );
    if (Number(due[0]?.n ?? 0) > 0) {
      return { rescheduleInMs: 30_000, summary };
    }
  }
  return { complete: true, summary };
}

async function handleGmailSync(ctx: JobContext): Promise<HandlerOutcome> {
  try {
    const summary = await syncGmailAndSafety({ log: ctx.log });
    await ctx.checkpoint({ progress: { ...summary } });
    return { complete: true, summary };
  } catch (error) {
    if (error instanceof GmailError && (error.kind === "auth" || error.kind === "not_connected")) {
      throw new PermanentJobError(error.message);
    }
    throw error;
  }
}

async function handleCleanup(ctx: JobContext): Promise<HandlerOutcome> {
  const summary = await runCleanup({ log: ctx.log });
  await ctx.checkpoint({ progress: { ...summary } });
  return { complete: true, summary };
}

const DAILY_CHILDREN: Array<{ type: PipelineJobType; priority: number; maxAttempts: number }> = [
  { type: "discovery", priority: 2, maxAttempts: 2 },
  { type: "website_qualification", priority: 3, maxAttempts: 2 },
  { type: "verification", priority: 2, maxAttempts: 3 },
  { type: "gmail_sync", priority: 5, maxAttempts: 2 },
  { type: "campaign_generation", priority: 3, maxAttempts: 2 },
  { type: "gmail_send", priority: 4, maxAttempts: 3 },
  { type: "cleanup", priority: 8, maxAttempts: 2 },
];

async function handleDailyWorkflow(ctx: JobContext): Promise<HandlerOutcome> {
  const payload = parseJson<{ day?: string }>(ctx.job.payload, {});
  const day = payload.day || dayKey();
  let ramp: { changed: boolean; limit: number } | null = null;
  try {
    ramp = await updateSendingRamp();
  } catch (error) {
    ctx.log("warn", `Could not update sending ramp: ${error instanceof Error ? error.message : String(error)}`);
  }

  const children: Array<{ type: string; id: string; status: string; created: boolean }> = [];
  for (const config of DAILY_CHILDREN) {
    const { job, created } = await enqueueDailyChild({
      type: config.type,
      day,
      priority: config.priority,
      maxAttempts: config.maxAttempts,
      parentId: ctx.job.id,
    });
    children.push({ type: config.type, id: job.id, status: job.status, created });
  }
  await setSetting("last_workflow_day", day);
  const summary = { day, ramp, children };
  await ctx.checkpoint({ progress: { day, childCount: children.length } });
  ctx.log("info", `Daily workflow enqueued ${children.filter((child) => child.created).length} new child job(s)`, {
    day,
    children,
  });
  return { complete: true, summary };
}

const CYCLE_CHILDREN: Array<{ type: PipelineJobType; priority: number; maxAttempts: number }> = [
  { type: "discovery", priority: 2, maxAttempts: 2 },
  { type: "website_qualification", priority: 3, maxAttempts: 2 },
  { type: "website_enrichment", priority: 4, maxAttempts: 2 },
  { type: "verification", priority: 2, maxAttempts: 3 },
  { type: "lead_reverification", priority: 6, maxAttempts: 2 },
  { type: "deliverability_check", priority: 7, maxAttempts: 2 },
  { type: "gmail_sync", priority: 8, maxAttempts: 2 },
  { type: "campaign_generation", priority: 3, maxAttempts: 2 },
  { type: "gmail_send", priority: 4, maxAttempts: 3 },
  { type: "cleanup", priority: 11, maxAttempts: 2 },
];

/**
 * Enqueue the idempotent automation cycle for the current UTC time bucket
 * (default 12 hours). Cron endpoints and the standalone worker call this; the
 * dedupe key ensures concurrent callers and restarts never duplicate a cycle.
 */
export async function ensureAutomationCycle(
  source = "worker",
  now = new Date(),
): Promise<{ job: JobRow; created: boolean; cycleKey: string }> {
  const cycleKey = await currentCycleKey(now);
  const { job, created } = await enqueueJob({
    type: "automation_cycle",
    dedupeKey: `cycle:${cycleKey}`,
    payload: { cycleKey, day: now.toISOString().slice(0, 10), source },
    priority: 1,
    maxAttempts: 2,
  });
  return { job, created, cycleKey };
}

async function handleAutomationCycle(ctx: JobContext): Promise<HandlerOutcome> {
  const payload = parseJson<{ cycleKey?: string; day?: string; source?: string }>(ctx.job.payload, {});
  const key = payload.cycleKey || (await currentCycleKey());
  const day = payload.day || dayKey();
  let cycleRows = await query<{ started_at: string; status: string }>(
    "SELECT started_at, status FROM scheduler_cycles WHERE cycle_key = ? LIMIT 1",
    [key],
  );
  let childRows = await query<JobRow>("SELECT * FROM jobs WHERE dedupe_key LIKE ?", [`cycle:${key}:%`]);

  // If there are no child jobs yet, start the cycle and fan out bounded children.
  if (childRows.length === 0) {
    if (cycleRows[0] && ["completed", "failed"].includes(cycleRows[0].status)) {
      return { complete: true, summary: { cycleKey: key, day, status: cycleRows[0].status, children: [] } };
    }
    await recordCycleState({ cycleKey: key, status: "running", triggeredBy: payload.source ?? "scheduler" });
    cycleRows = await query<{ started_at: string; status: string }>(
      "SELECT started_at, status FROM scheduler_cycles WHERE cycle_key = ? LIMIT 1",
      [key],
    );
    const startedAt = cycleRows[0]?.started_at ?? nowIso();
    const windowMinutes = Math.max(10, Math.min(180, Math.round(await getNumberSetting("automation_window_minutes", 150))));
    const windowEndsAt = new Date(Date.parse(startedAt) + windowMinutes * 60 * 1000).toISOString();
    const discoveryEnabled = await isDiscoveryEnabled();
    const sendingEnabled = await isSendingEnabled();
    for (const config of CYCLE_CHILDREN) {
      if (config.type === "discovery" && !discoveryEnabled) continue;
      if (config.type === "gmail_send" && !sendingEnabled) continue;
      await enqueueJob({
        type: config.type,
        dedupeKey: `cycle:${key}:${config.type}`,
        payload: { day, cycleKey: key, windowEndsAt },
        priority: config.priority,
        maxAttempts: config.maxAttempts,
        parentId: ctx.job.id,
      });
    }
    childRows = await query<JobRow>("SELECT * FROM jobs WHERE dedupe_key LIKE ?", [`cycle:${key}:%`]);
    ctx.log("info", `Automation cycle ${key} enqueued ${childRows.length} bounded child job(s)`, {
      cycleKey: key,
      windowEndsAt,
      discoveryEnabled,
      sendingEnabled,
      children: childRows.map((child) => ({ type: child.type, id: child.id })),
    });
  }

  const statuses = childRows.map((child) => `${child.type}:${child.status}`);
  const active = childRows.filter((child) => ["pending", "running", "paused"].includes(child.status));
  if (active.length > 0) {
    const summary = {
      cycleKey: key,
      day,
      status: "running",
      active: active.map((child) => ({ id: child.id, type: child.type, status: child.status })),
      statuses,
    };
    await ctx.checkpoint({ progress: summary });
    return { rescheduleInMs: 10_000, summary };
  }

  const failed = childRows.filter((child) => child.status === "failed");
  if (failed.length > 0) {
    const summary = {
      cycleKey: key,
      day,
      status: "failed",
      failed: failed.map((child) => ({ id: child.id, type: child.type, error: child.last_error })),
      statuses,
    };
    await recordCycleState({ cycleKey: key, status: "failed", summary });
    const failures = Math.max(0, Number(await getSetting("consecutive_schedule_failures", "0")) || 0);
    if (failures >= 2) {
      await notify({
        type: "scheduled_failure",
        level: "error",
        title: "Repeated scheduled automation failure",
        message: `Automation cycle ${key} failed after ${failures} consecutive schedule failures. Failed jobs: ${failed
          .map((child) => `${child.type}${child.last_error ? ` (${child.last_error})` : ""}`)
          .join("; ")}`,
        dedupeKey: `scheduled_failure:${key}`,
        data: { cycleKey: key, failures },
      });
    }
    ctx.log("error", `Automation cycle ${key} finished with ${failed.length} failed child job(s)`, { statuses });
    return { complete: true, summary };
  }

  const summary = { cycleKey: key, day, status: "completed", statuses };
  await recordCycleState({ cycleKey: key, status: "completed", summary });
  await ctx.checkpoint({ progress: summary });
  ctx.log("info", `Automation cycle ${key} completed all ${childRows.length} child job(s)`, { statuses });
  return { complete: true, summary };
}

const HANDLERS: Record<string, JobHandler> = {
  daily_workflow: handleDailyWorkflow,
  automation_cycle: handleAutomationCycle,
  discovery: handleDiscovery,
  website_qualification: handleWebsiteQualification,
  website_enrichment: handleWebsiteEnrichment,
  verification: handleVerification,
  lead_reverification: handleLeadReverification,
  deliverability_check: handleDeliverabilityCheck,
  campaign_generation: handleCampaignGeneration,
  gmail_send: handleGmailSend,
  gmail_sync: handleGmailSync,
  cleanup: handleCleanup,
};

// ── Queue processing ────────────────────────────────────────────────────────

async function claimNextJob(workerId: string): Promise<JobRow | null> {
  const now = nowIso();
  const reclaim = await run(
    `UPDATE jobs
     SET status = 'pending', locked_by = NULL, lease_until = NULL,
         run_after = ?, last_error = COALESCE(last_error, 'Worker lease expired; job requeued'),
         updated_at = ?
     WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?`,
    [now, now, now],
  );
  if (reclaim > 0) {
    await recordSystemEvent("warn", `Recovered ${reclaim} job(s) with an expired worker lease`, { workerId });
  }

  const candidates = await query<JobRow>(
    `SELECT * FROM jobs
     WHERE status = 'pending' AND run_after <= ?
     ORDER BY priority ASC, created_at ASC
     LIMIT 10`,
    [now],
  );
  const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
  for (const candidate of candidates) {
    const changed = await run(
      `UPDATE jobs
       SET status = 'running', attempts = attempts + 1,
           started_at = COALESCE(started_at, ?), locked_by = ?, lease_until = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
      [now, workerId, leaseUntil, now, candidate.id],
    );
    if (changed > 0) return getJob(candidate.id);
  }
  return null;
}

async function checkpointJob(
  jobId: string,
  workerId: string,
  patch: { cursor?: string | null; progress?: Record<string, unknown> | null },
): Promise<void> {
  const now = nowIso();
  const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
  await run(
    `UPDATE jobs
     SET cursor = COALESCE(?, cursor),
         progress = COALESCE(?, progress),
         lease_until = ?, updated_at = ?
     WHERE id = ? AND locked_by = ? AND status = 'running'`,
    [
      patch.cursor === undefined ? null : patch.cursor,
      patch.progress === undefined || patch.progress === null ? null : JSON.stringify(patch.progress),
      leaseUntil,
      now,
      jobId,
      workerId,
    ],
  );
}

async function completeJob(jobId: string, summary: unknown): Promise<void> {
  const now = nowIso();
  await run(
    `UPDATE jobs
     SET status = 'completed', progress = ?, last_error = NULL,
         locked_by = NULL, lease_until = NULL, finished_at = ?, updated_at = ?
     WHERE id = ? AND status = 'running'`,
    [summary === undefined ? null : JSON.stringify(summary).slice(0, 4000), now, now, jobId],
  );
}

async function rescheduleJob(jobId: string, delayMs: number, summary: unknown): Promise<void> {
  const now = nowIso();
  const runAfter = new Date(Date.now() + Math.max(250, delayMs)).toISOString();
  await run(
    `UPDATE jobs
     SET status = 'pending', run_after = ?, attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
         progress = COALESCE(?, progress), locked_by = NULL, lease_until = NULL,
         last_error = NULL, updated_at = ?
     WHERE id = ? AND status = 'running'`,
    [
      runAfter,
      summary === undefined ? null : JSON.stringify(summary).slice(0, 4000),
      now,
      jobId,
    ],
  );
}

async function failJob(job: JobRow, error: unknown, permanent: boolean): Promise<"failed" | "pending" | "interrupted"> {
  const now = nowIso();
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  const exhausted = permanent || job.attempts >= job.max_attempts;
  if (exhausted) {
    const changed = await run(
      `UPDATE jobs
       SET status = 'failed', last_error = ?, locked_by = NULL, lease_until = NULL,
           finished_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running'`,
      [message, now, now, job.id],
    );
    if (changed === 0) return "interrupted";
    await logJobEvent(job.id, "error", permanent ? `Job failed permanently: ${message}` : `Job failed after ${job.attempts} attempt(s): ${message}`);
    if (job.type === "automation_cycle" || job.type === "daily_workflow") {
      try {
        const cycleKey =
          job.type === "automation_cycle"
            ? parseJson<{ cycleKey?: string }>(job.payload, {}).cycleKey || (await currentCycleKey())
            : `daily_${dayKey()}`;
        await recordCycleState({
          cycleKey,
          status: "failed",
          triggeredBy: job.type,
          summary: { jobId: job.id, error: message },
        });
        const failures = Math.max(0, Number(await getSetting("consecutive_schedule_failures", "0")) || 0);
        if (failures >= 2) {
          await notify({
            type: "scheduled_failure",
            level: "error",
            title: "Repeated scheduled automation failure",
            message: `Scheduled workflow failed (${failures} consecutive failures). Last error: ${message}`,
            dedupeKey: `scheduled_failure:${cycleKey}`,
            data: { jobId: job.id, jobType: job.type, failures, error: message },
          });
        }
      } catch {
        // Failure recording must never mask the original job failure.
      }
    }
    return "failed";
  }
  const backoff = Math.min(30 * 60 * 1000, 30_000 * 2 ** Math.max(0, job.attempts - 1));
  const changed = await run(
    `UPDATE jobs
     SET status = 'pending', last_error = ?, run_after = ?, locked_by = NULL,
         lease_until = NULL, updated_at = ?
     WHERE id = ? AND status = 'running'`,
    [message, new Date(Date.now() + backoff).toISOString(), now, job.id],
  );
  if (changed === 0) return "interrupted";
  await logJobEvent(job.id, "warn", `Job attempt ${job.attempts} failed; retrying in ${Math.round(backoff / 1000)}s: ${message}`);
  return "pending";
}

export interface ProcessJobsOptions {
  workerId?: string;
  /** Wall-clock budget for this processDueJobs call. */
  timeBudgetMs?: number;
  /** Per-job deadline used by handlers. */
  jobTimeBudgetMs?: number;
  maxJobs?: number;
}

export interface ProcessedJobResult {
  id: string;
  type: string;
  outcome: "completed" | "rescheduled" | "failed" | "pending" | "paused" | "cancelled";
  error?: string;
}

export interface ProcessJobsSummary {
  workerId: string;
  processed: number;
  completed: number;
  rescheduled: number;
  failed: number;
  paused: number;
  cancelled: number;
  jobs: ProcessedJobResult[];
  durationMs: number;
}

function defaultWorkerId(): string {
  return `worker-${hostname()}-${process.pid}-${randomUUID().slice(0, 6)}`;
}

export async function processDueJobs(options: ProcessJobsOptions = {}): Promise<ProcessJobsSummary> {
  const workerId = options.workerId ?? defaultWorkerId();
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1_000, options.timeBudgetMs ?? 60_000);
  const jobBudget = Math.max(1_500, options.jobTimeBudgetMs ?? 60_000);
  const maxJobs = Math.max(1, options.maxJobs ?? 50);
  const summary: ProcessJobsSummary = {
    workerId,
    processed: 0,
    completed: 0,
    rescheduled: 0,
    failed: 0,
    paused: 0,
    cancelled: 0,
    jobs: [],
    durationMs: 0,
  };

  await setSetting("worker_heartbeat_at", nowIso());
  await setSetting("worker_heartbeat_id", workerId);

  while (summary.processed < maxJobs && Date.now() < deadline) {
    const job = await claimNextJob(workerId);
    if (!job) break;
    const handler = HANDLERS[job.type];
    const jobDeadline = Math.max(Date.now() + 1_500, Math.min(Date.now() + jobBudget, deadline + 5_000));
    const log: JobLog = (level, message, data) => {
      void logJobEvent(job.id, level, message, data).catch(() => undefined);
    };
    const ctx: JobContext = {
      job,
      workerId,
      deadline: jobDeadline,
      log,
      checkpoint: (patch) => checkpointJob(job.id, workerId, patch),
      control: async () => {
        const current = await getJob(job.id);
        if (!current) return "other";
        if (current.status === "running" || current.status === "paused" || current.status === "cancelled") {
          return current.status;
        }
        return "other";
      },
    };

    summary.processed += 1;
    try {
      if (!handler) throw new PermanentJobError(`Unknown job type: ${job.type}`);
      const outcome = await handler(ctx);
      const current = await getJob(job.id);
      if (current?.status === "paused" || current?.status === "cancelled") {
        if (current.status === "paused") summary.paused += 1;
        else summary.cancelled += 1;
        summary.jobs.push({ id: job.id, type: job.type, outcome: current.status });
      } else if ("complete" in outcome) {
        await completeJob(job.id, outcome.summary);
        summary.completed += 1;
        summary.jobs.push({ id: job.id, type: job.type, outcome: "completed" });
      } else {
        await rescheduleJob(job.id, outcome.rescheduleInMs, outcome.summary);
        summary.rescheduled += 1;
        summary.jobs.push({ id: job.id, type: job.type, outcome: "rescheduled" });
      }
    } catch (error) {
      const permanent = error instanceof PermanentJobError;
      const state = await failJob(job, error, permanent);
      if (state === "interrupted") {
        const current = await getJob(job.id);
        if (current?.status === "paused") summary.paused += 1;
        else if (current?.status === "cancelled") summary.cancelled += 1;
        summary.jobs.push({
          id: job.id,
          type: job.type,
          outcome: current?.status === "cancelled" ? "cancelled" : "paused",
        });
      } else if (state === "failed") {
        summary.failed += 1;
        summary.jobs.push({
          id: job.id,
          type: job.type,
          outcome: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      } else {
        summary.jobs.push({
          id: job.id,
          type: job.type,
          outcome: "pending",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await setSetting("worker_heartbeat_at", nowIso());
  }

  summary.durationMs = Date.now() - startedAt;
  await setSetting("worker_heartbeat_at", nowIso());
  await setSetting("worker_last_summary", JSON.stringify(summary).slice(0, 2000));
  return summary;
}

export interface WorkerLoopOptions {
  workerId?: string;
  pollMs?: number;
  timeBudgetMs?: number;
  jobTimeBudgetMs?: number;
  maxJobs?: number;
  signal?: AbortSignal;
  log?: JobLog;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const end = Date.now() + Math.max(0, ms);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    const tick = () => {
      if (signal?.aborted || Date.now() >= end) return finish();
      // Short chunks keep the wait responsive after OS suspend/resume and
      // let shutdown abort promptly even after a very long poll interval.
      timer = setTimeout(tick, Math.min(1_000, Math.max(0, end - Date.now())));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // Keep a referenced timer alive so the standalone worker never exits
    // merely because it is idle between polls.
    timer = setTimeout(tick, Math.min(1_000, Math.max(0, end - Date.now())));
  });
}

/** Long-running standalone worker (`npm run worker`). */
export async function runWorkerLoop(options: WorkerLoopOptions = {}): Promise<void> {
  const workerId = options.workerId ?? defaultWorkerId();
  const pollMs = Math.max(250, options.pollMs ?? 2_000);
  const log = options.log ?? (() => undefined);
  const signal = options.signal;
  log("info", `Worker started (${workerId})`, { pollMs });

  const heartbeat = setInterval(() => {
    void setSetting("worker_heartbeat_at", nowIso())
      .then(() => setSetting("worker_heartbeat_id", workerId))
      .catch(() => undefined);
  }, 15_000);

  let ensuredWorkflowKey = "";
  let ensuredWorkflowDay = "";
  let consecutiveErrors = 0;
  try {
    while (!signal?.aborted) {
      try {
        // A continuously running worker automatically enqueues the current
        // 12-hour (configurable) automation cycle, even without an external
        // cron ping. Dedupe keys keep this idempotent across restarts and
        // multiple worker processes.
        const today = dayKey();
        const cycle = await ensureAutomationCycle("worker");
        if (ensuredWorkflowKey !== cycle.cycleKey) {
          const { job, created, cycleKey } = cycle;
          ensuredWorkflowKey = cycleKey;
          ensuredWorkflowDay = today;
          log(
            "info",
            created
              ? `Queued automatic daily workflow cycle ${cycleKey} for ${today}`
              : `Automatic daily workflow cycle ${cycleKey} for ${today} already exists`,
            { jobId: job.id, status: job.status, cycleKey, source: "worker" },
          );
        } else if (ensuredWorkflowDay !== today) {
          ensuredWorkflowDay = today;
        }
        const summary = await processDueJobs({
          workerId,
          timeBudgetMs: options.timeBudgetMs ?? 8 * 60 * 1000,
          jobTimeBudgetMs: options.jobTimeBudgetMs ?? 75_000,
          maxJobs: options.maxJobs ?? 100,
        });
        consecutiveErrors = 0;
        if (summary.processed > 0) {
          log("info", `Worker pass: ${summary.processed} job(s)`, {
            completed: summary.completed,
            rescheduled: summary.rescheduled,
            failed: summary.failed,
            paused: summary.paused,
            cancelled: summary.cancelled,
            durationMs: summary.durationMs,
          });
        }
        const waitMs = summary.processed > 0 && summary.rescheduled > 0 ? 500 : pollMs;
        const waitStartedAt = Date.now();
        await sleep(waitMs, signal);
        // If the OS suspended the machine (or the timer was otherwise delayed),
        // drop any stale remote DB connection before the next poll.
        if (!signal?.aborted && Date.now() - waitStartedAt - waitMs > 15_000) {
          log("info", "Worker resumed after a delay/sleep; recycling database connection.");
          await closeDb().catch(() => undefined);
        }
      } catch (error) {
        consecutiveErrors += 1;
        log("error", `Worker loop error: ${error instanceof Error ? error.message : String(error)}`);
        // Recover from stale network/DB clients instead of sitting broken
        // until someone manually restarts the worker.
        if (consecutiveErrors >= 2) {
          await closeDb().catch(() => undefined);
          log("warn", "Worker recycled its database connection after repeated errors.");
          if (consecutiveErrors === 2 || consecutiveErrors % 10 === 0) {
            await notify({
              type: "critical_failure",
              level: "error",
              title: "Worker loop repeated errors",
              message: `The background worker hit ${consecutiveErrors} consecutive loop errors and recycled its database connection. Last error: ${
                error instanceof Error ? error.message : String(error)
              }`.slice(0, 2000),
              dedupeKey: `critical_worker:${new Date().toISOString().slice(0, 13)}`,
              data: { consecutiveErrors },
            }).catch(() => undefined);
          }
        }
        await sleep(Math.min(30_000, Math.max(pollMs, 1_000) * (1 + consecutiveErrors)), signal);
      }
    }
  } finally {
    clearInterval(heartbeat);
    log("info", "Worker stopped.");
  }
}
