import {
  getBoolSetting,
  getNumberSetting,
  getSetting,
  nowIso,
  parseJson,
  query,
  run,
  setSetting,
} from "@/lib/db";
import { CRAWL_PLACES, CRAWL_TRADES, type CrawlPlace } from "@/lib/crawler/config";
import { parseJsonStringArray, COUNTRIES, findCountry } from "@/lib/discovery/catalog";
import { matchAudience } from "@/lib/osm/tags";

export type QualificationMode = "no_website" | "any_legitimate";

export async function getQualificationMode(): Promise<QualificationMode> {
  const raw = (await getSetting("qualification_mode", "no_website")).trim().toLowerCase();
  return raw === "any_legitimate" ? "any_legitimate" : "no_website";
}

export async function isDiscoveryEnabled(): Promise<boolean> {
  return getBoolSetting("discovery_enabled", true);
}

export async function isSendingEnabled(): Promise<boolean> {
  return getBoolSetting("sending_enabled", true);
}

export function cycleKeyFor(date = new Date(), cycleHours = 12): string {
  const hours = Math.max(1, Math.min(24, Math.round(cycleHours || 12)));
  const bucket = Math.floor(date.getUTCHours() / hours) * hours;
  const day = date.toISOString().slice(0, 10);
  return `${day}T${String(bucket).padStart(2, "0")}`;
}

export async function currentCycleKey(date = new Date()): Promise<string> {
  const hours = await getNumberSetting("automation_cycle_hours", 12);
  return cycleKeyFor(date, hours);
}

export function nextCycleAt(from = new Date(), cycleHours = 12): string {
  const hours = Math.max(1, Math.min(24, Math.round(cycleHours || 12)));
  const next = new Date(from.getTime());
  next.setUTCMinutes(0, 0, 0);
  const currentBucket = Math.floor(next.getUTCHours() / hours) * hours;
  next.setUTCHours(currentBucket + hours);
  return next.toISOString();
}

export async function getDiscoveryFilters(): Promise<{
  regions: string[];
  countryCodes: string[];
  countries: string[];
  industries: string[];
  places: CrawlPlace[];
  trades: string[];
}> {
  const regions = parseJsonStringArray(await getSetting("discovery_regions", ""), [
    "Africa",
    "Europe",
    "North America",
    "South America",
    "Asia",
    "Oceania",
  ]);
  const rawCountryCodes = await getSetting("discovery_country_codes", "");
  const explicitCodes = parseJsonStringArray(rawCountryCodes, []).map((code) => code.toUpperCase());
  const allowedByRegion = new Set(
    COUNTRIES.filter((country) => regions.includes(country.region)).map((country) => country.code),
  );
  // Explicit country codes are intersected with configured regions. When no
  // country codes are set, derive them from the selected regions.
  const activeCodes =
    explicitCodes.length > 0
      ? new Set(explicitCodes.filter((code) => allowedByRegion.has(code)))
      : allowedByRegion;
  const places = CRAWL_PLACES.filter((place) => {
    const country = findCountry(place.country);
    return !country || activeCodes.has(country.code);
  });
  const rawIndustries = await getSetting("discovery_industries", "");
  const explicitIndustries = parseJsonStringArray(rawIndustries, []);
  const industries = explicitIndustries.length > 0 ? explicitIndustries : CRAWL_TRADES.slice(0, 10);
  const matchingTrades = explicitIndustries.length > 0
    ? CRAWL_TRADES.filter((trade) => {
        const haystack = trade.toLowerCase();
        return explicitIndustries.some((industry) => {
          const needle = industry.toLowerCase();
          return haystack.includes(needle) || needle.includes(haystack) || (matchAudience(industry).filters.length > 0 && trade === industry);
        });
      })
    : CRAWL_TRADES.slice(0, 10);
  // Keep configured free-text industries even if they are not in the built-in list.
  const trades = matchingTrades.length > 0 ? matchingTrades : explicitIndustries.length > 0 ? explicitIndustries : CRAWL_TRADES;
  return {
    regions,
    countryCodes: [...activeCodes],
    countries: COUNTRIES.filter((country) => activeCodes.has(country.code)).map((country) => country.name),
    industries,
    // If explicit filters resolve to no known cities, keep an empty place list
    // rather than silently ignoring the filters and querying the whole world.
    places: activeCodes.size > 0 ? places : [],
    trades,
  };
}

export interface ProspectProgress {
  qualified: number;
  target: number;
  remaining: number;
  milestoneReached: boolean;
  milestoneReachedAt: string | null;
  verifiedValid: number;
  byStatus: Record<string, number>;
}

export async function getProspectProgress(): Promise<ProspectProgress> {
  const target = Math.max(1, Math.round(await getNumberSetting("prospect_target", 1000)));
  const rows = await query<{ email_status: string; n: number }>(
    "SELECT email_status, COUNT(*) AS n FROM leads WHERE status = 'active' GROUP BY email_status",
  );
  const byStatus: Record<string, number> = {};
  for (const row of rows) byStatus[row.email_status || "unknown"] = Number(row.n ?? 0);
  const verifiedValid = byStatus.valid ?? 0;
  // The 1,000-prospect milestone counts qualified, sendable, verified rows.
  // Screened risky/unknown/invalid contacts remain visible in the database but
  // must not inflate the qualified target.
  const qualified = verifiedValid;
  const reachedAt = await getSetting("prospect_milestone_1000_reached_at", "");
  return {
    qualified,
    target,
    remaining: Math.max(0, target - qualified),
    milestoneReached: qualified >= target || Boolean(reachedAt),
    milestoneReachedAt: reachedAt || (qualified >= target ? nowIso() : null),
    verifiedValid,
    byStatus,
  };
}

export async function recordCycleState(input: {
  cycleKey: string;
  status: "running" | "completed" | "failed";
  triggeredBy?: string | null;
  summary?: Record<string, unknown> | null;
}): Promise<void> {
  const now = nowIso();
  await run(
    `INSERT INTO scheduler_cycles (cycle_key, status, triggered_by, started_at, completed_at, summary, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cycle_key) DO UPDATE SET
       status = excluded.status,
       triggered_by = COALESCE(excluded.triggered_by, scheduler_cycles.triggered_by),
       completed_at = CASE WHEN excluded.status = 'completed' THEN excluded.completed_at ELSE scheduler_cycles.completed_at END,
       summary = COALESCE(excluded.summary, scheduler_cycles.summary),
       updated_at = excluded.updated_at`,
    [
      input.cycleKey,
      input.status,
      input.triggeredBy ?? null,
      now,
      input.status === "completed" ? now : null,
      input.summary ? JSON.stringify(input.summary).slice(0, 4000) : null,
      now,
    ],
  );
  if (input.status === "running") {
    await setSetting("last_cycle_key", input.cycleKey);
    await setSetting("last_cycle_started_at", now);
    await setSetting("last_cycle_status", "running");
  } else if (input.status === "completed") {
    await setSetting("last_cycle_completed_at", now);
    await setSetting("last_cycle_status", "completed");
    await setSetting("last_schedule_success_at", now);
    await setSetting("consecutive_schedule_failures", "0");
  } else if (input.status === "failed") {
    await setSetting("last_cycle_status", "failed");
    const failures = Math.max(0, Math.round(Number(await getSetting("consecutive_schedule_failures", "0")) || 0)) + 1;
    await setSetting("consecutive_schedule_failures", String(failures));
    await setSetting("last_schedule_failure_at", now);
  }
}

export async function updateProspectMilestone(): Promise<{ reached: boolean; newlyReached: boolean }> {
  const progress = await getProspectProgress();
  const already = await getSetting("prospect_milestone_1000_reached_at", "");
  if (progress.qualified >= progress.target && !already) {
    const now = nowIso();
    await setSetting("prospect_milestone_1000_reached_at", now);
    return { reached: true, newlyReached: true };
  }
  return { reached: progress.qualified >= progress.target || Boolean(already), newlyReached: false };
}

export async function getSchedulerState() {
  const settings = await query<{ key: string; value: string }>(
    `SELECT key, value FROM settings WHERE key IN (
       'automation_cycle_hours','automation_window_minutes','last_cycle_key','last_cycle_started_at',
       'last_cycle_completed_at','last_cycle_status','consecutive_schedule_failures',
       'last_schedule_failure_at','last_schedule_success_at','worker_heartbeat_at','worker_heartbeat_id',
       'discovery_enabled','sending_enabled','qualification_mode'
     )`,
  );
  const map = Object.fromEntries(settings.map((row) => [row.key, row.value]));
  const cycleHours = Math.max(1, Math.round(Number(map.automation_cycle_hours ?? "12") || 12));
  const cycles = await query<{
    cycle_key: string;
    status: string;
    triggered_by: string | null;
    started_at: string;
    completed_at: string | null;
    summary: string | null;
  }>("SELECT * FROM scheduler_cycles ORDER BY started_at DESC LIMIT 10");
  return {
    cycleHours,
    windowMinutes: Math.max(10, Math.round(Number(map.automation_window_minutes ?? "150") || 150)),
    lastCycleKey: map.last_cycle_key || null,
    lastCycleStartedAt: map.last_cycle_started_at || null,
    lastCycleCompletedAt: map.last_cycle_completed_at || null,
    lastCycleStatus: map.last_cycle_status || null,
    consecutiveFailures: Number(map.consecutive_schedule_failures ?? "0") || 0,
    lastFailureAt: map.last_schedule_failure_at || null,
    lastSuccessAt: map.last_schedule_success_at || null,
    nextRunAt: nextCycleAt(new Date(), cycleHours),
    workerHeartbeatAt: map.worker_heartbeat_at || null,
    workerHeartbeatId: map.worker_heartbeat_id || null,
    discoveryEnabled: map.discovery_enabled !== "false",
    sendingEnabled: map.sending_enabled !== "false",
    qualificationMode: map.qualification_mode === "any_legitimate" ? "any_legitimate" : "no_website",
    cycles: cycles.map((cycle) => ({
      ...cycle,
      summary: parseJson<Record<string, unknown> | null>(cycle.summary, null),
    })),
  };
}

export async function getVerificationExpiryDays(): Promise<number> {
  return Math.max(1, Math.min(180, Math.round(await getNumberSetting("verification_expiry_days", 30))));
}

export async function getQualificationMinScore(): Promise<number> {
  return Math.max(0, Math.min(100, Math.round(await getNumberSetting("qualification_min_score", 50))));
}

export async function getGlobalTargetProgress(): Promise<{
  target: number;
  qualified: number;
  remaining: number;
}> {
  const progress = await getProspectProgress();
  return { target: progress.target, qualified: progress.qualified, remaining: progress.remaining };
}

export function isValidQualificationMode(value: unknown): value is QualificationMode {
  return value === "no_website" || value === "any_legitimate";
}

export async function getVerificationProviderName(): Promise<string> {
  const envProvider = (process.env.EMAIL_VERIFICATION_PROVIDER ?? "").trim().toLowerCase();
  if (envProvider) return envProvider;
  return (await getSetting("verification_provider", "builtin")).trim().toLowerCase() || "builtin";
}
