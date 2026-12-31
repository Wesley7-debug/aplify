import {
  getAllSettings,
  getBoolSetting,
  getNumberSetting,
  getSetting,
  nowIso,
  query,
  run,
  setSetting,
} from "@/lib/db";

export function dayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function startOfUtcDay(date = new Date()): string {
  return `${dayKey(date)}T00:00:00.000Z`;
}

export async function isAutomationPaused(): Promise<boolean> {
  return getBoolSetting("automation_paused", false);
}

export async function recordSystemEvent(
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
): Promise<void> {
  await run(
    "INSERT INTO job_events (job_id, level, message, data, created_at) VALUES (NULL, ?, ?, ?, ?)",
    [level, message, data ? JSON.stringify(data) : null, nowIso()],
  );
}

export async function pauseAutomation(reason: string, source = "system"): Promise<void> {
  const now = nowIso();
  const already = await isAutomationPaused();
  await setSetting("automation_paused", "true");
  await setSetting("safety_hold_reason", reason);
  await setSetting("safety_hold_source", source);
  await setSetting("safety_hold_at", now);
  if (!already) {
    await recordSystemEvent("warn", `Automation paused: ${reason}`, { source });
  }
}

export async function resumeAutomation(source = "admin"): Promise<void> {
  const wasPaused = await isAutomationPaused();
  const hold = await getSetting("safety_hold_reason", "");
  await setSetting("automation_paused", "false");
  await setSetting("safety_hold_reason", "");
  await setSetting("safety_hold_source", "");
  if (wasPaused) {
    await recordSystemEvent("info", "Automation resumed", { source, clearedReason: hold || null });
  }
}

export interface DailySendAllowance {
  configuredLimit: number;
  effectiveLimit: number;
  rampEnabled: boolean;
  rampCurrentLimit: number;
  sentToday: number;
  remainingToday: number;
  startOfDay: string;
}

export async function getDailySendAllowance(now = new Date()): Promise<DailySendAllowance> {
  const configuredLimit = Math.max(1, await getNumberSetting("daily_send_limit", 15));
  const rampEnabled = await getBoolSetting("send_ramp_enabled", false);
  const rampCurrentLimit = Math.max(1, await getNumberSetting("ramp_current_limit", configuredLimit));
  const effectiveLimit = rampEnabled ? Math.min(configuredLimit, rampCurrentLimit) : configuredLimit;
  const startOfDay = startOfUtcDay(now);
  const rows = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM outreach_history WHERE sent_at IS NOT NULL AND sent_at >= ?`,
    [startOfDay],
  );
  const sentToday = Number(rows[0]?.n ?? 0);
  return {
    configuredLimit,
    effectiveLimit,
    rampEnabled,
    rampCurrentLimit,
    sentToday,
    remainingToday: Math.max(0, effectiveLimit - sentToday),
    startOfDay,
  };
}

export interface SendingSafetyMetrics {
  sent: number;
  bounced: number;
  replied: number;
  bounceRate: number;
  windowDays: number;
}

export async function getSendingSafetyMetrics(windowDays = 30): Promise<SendingSafetyMetrics> {
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = await query<{ sent: number; bounced: number; replied: number }>(
    `SELECT COUNT(*) AS sent,
            SUM(CASE WHEN bounced_at IS NOT NULL OR status = 'bounced' THEN 1 ELSE 0 END) AS bounced,
            SUM(CASE WHEN replied_at IS NOT NULL OR status = 'replied' THEN 1 ELSE 0 END) AS replied
     FROM outreach_history WHERE sent_at IS NOT NULL AND sent_at >= ?`,
    [since],
  );
  const sent = Number(rows[0]?.sent ?? 0);
  const bounced = Number(rows[0]?.bounced ?? 0);
  const replied = Number(rows[0]?.replied ?? 0);
  return {
    sent,
    bounced,
    replied,
    bounceRate: sent > 0 ? bounced / sent : 0,
    windowDays,
  };
}

/** Pause automatically when bounce rate crosses the configured safety threshold. */
export async function applySendingSafety(): Promise<{ paused: boolean; reason?: string }> {
  const metrics = await getSendingSafetyMetrics(30);
  const minSample = Math.max(1, await getNumberSetting("bounce_min_sample", 20));
  const threshold = Math.max(0.01, await getNumberSetting("bounce_pause_threshold", 0.05));
  if (metrics.sent >= minSample && metrics.bounceRate > threshold) {
    const reason = `Bounce rate ${(metrics.bounceRate * 100).toFixed(1)}% exceeded ${(threshold * 100).toFixed(1)}% threshold (${metrics.bounced}/${metrics.sent} in ${metrics.windowDays} days).`;
    await pauseAutomation(reason, "bounce_monitor");
    return { paused: true, reason };
  }
  return { paused: false };
}

/**
 * Conservative ramp-up: when enabled, starts from the current ramp limit and
 * raises it by 5 only after 7 days with a healthy bounce rate and no hold.
 */
export async function updateSendingRamp(): Promise<{ changed: boolean; limit: number }> {
  const configured = Math.max(1, await getNumberSetting("daily_send_limit", 15));
  const enabled = await getBoolSetting("send_ramp_enabled", false);
  const current = Math.max(1, await getNumberSetting("ramp_current_limit", configured));
  if (!enabled) return { changed: false, limit: configured };
  const today = dayKey();
  const last = await getSetting("ramp_last_increase_date", "");
  if (!last) {
    await setSetting("ramp_last_increase_date", today);
    return { changed: true, limit: Math.min(current, configured) };
  }
  const days = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86_400_000);
  if (days < 7) return { changed: false, limit: Math.min(current, configured) };
  if (await isAutomationPaused()) return { changed: false, limit: Math.min(current, configured) };

  const metrics = await getSendingSafetyMetrics(7);
  const threshold = Math.max(0.01, await getNumberSetting("bounce_pause_threshold", 0.05));
  if (metrics.sent < 5 || metrics.bounceRate > threshold) {
    return { changed: false, limit: Math.min(current, configured) };
  }
  const next = Math.min(configured, current + 5);
  await setSetting("ramp_current_limit", String(next));
  await setSetting("ramp_last_increase_date", today);
  await recordSystemEvent("info", `Sending ramp increased to ${next}/day`, {
    previous: current,
    configured,
    metrics,
  });
  return { changed: next !== current, limit: next };
}

export async function getAutomationState() {
  const paused = await isAutomationPaused();
  const settings = await getAllSettings();
  const lastCompleted = await query<{ at: string | null }>(
    "SELECT MAX(finished_at) AS at FROM jobs WHERE status = 'completed' AND finished_at IS NOT NULL",
  );
  return {
    paused,
    holdReason: settings.safety_hold_reason || null,
    holdSource: settings.safety_hold_source || null,
    holdAt: settings.safety_hold_at || null,
    lastCronAt: settings.last_cron_at || null,
    lastCronDay: settings.last_cron_day || null,
    lastSuccessfulRunAt: lastCompleted[0]?.at ?? null,
    lastWorkflowDay: settings.last_workflow_day || null,
    lastGmailSyncAt: settings.last_gmail_sync_at || null,
    workerHeartbeatAt: settings.worker_heartbeat_at || null,
    workerHeartbeatId: settings.worker_heartbeat_id || null,
  };
}
