import { randomUUID } from "node:crypto";
import { getSetting, nowIso, parseJson, query, run } from "@/lib/db";
import { CRAWL_PLACES, CRAWL_TRADES } from "@/lib/crawler/config";
import { BULK_COUNTRIES } from "@/lib/discovery/catalog";
import { getQualificationMode } from "@/lib/autonomy";
import { tilesFor } from "@/lib/crawler/overpass";
import { runDailyDiscovery, type DiscoveryCursor } from "@/lib/discovery/osm";
import { listOvertureParquetFiles, runDailyOvertureDiscovery } from "@/lib/discovery/overture";

/**
 * Bulk discovery runs.
 *
 * A run is a persistent `jobs` row holding the filters/target and a
 * `discovery_runs` row for dashboard history. Overture Maps (local parquet
 * slices) is preferred when present; OpenStreetMap Overpass is used as a live
 * fallback. Every candidate still enters staging only and must pass website
 * qualification and two-stage email verification before it can become a lead.
 */

export { BULK_COUNTRIES };

export type BulkSource = "auto" | "overture" | "osm";

export interface BulkDiscoveryInput {
  country: string;
  city?: string | null;
  industry?: string | null;
  target?: number;
  source?: BulkSource;
}

export interface BulkDiscoveryRunRow {
  id: string;
  country: string;
  country_code: string;
  city: string | null;
  industry: string | null;
  target: number;
  source: string;
  status: string;
  job_id: string | null;
  discovered: number;
  new_businesses: number;
  emails_staged: number;
  queries: number;
  errors: number;
  cursor: string | null;
  last_error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NormalizedBulkInput {
  country: string;
  countryCode: string;
  city: string | null;
  industry: string | null;
  target: number;
  source: BulkSource;
}

export function normalizeBulkInput(input: BulkDiscoveryInput): NormalizedBulkInput {
  const country = (input.country ?? "").trim();
  const match = BULK_COUNTRIES.find(
    (item) => item.name.toLowerCase() === country.toLowerCase() || item.code === country.toUpperCase(),
  );
  if (!match) throw new Error("Country must be a supported ISO country name or code in the discovery catalogue.");
  const city = (input.city ?? "").trim().slice(0, 100) || null;
  const industry = (input.industry ?? "").trim().slice(0, 120) || null;
  const targetRaw = Number(input.target ?? 20000);
  if (!Number.isFinite(targetRaw) || targetRaw < 1) throw new Error("Target must be a positive number.");
  const target = Math.max(1, Math.min(250_000, Math.round(targetRaw)));
  const sourceRaw = (input.source ?? "auto") as BulkSource;
  if (!["auto", "overture", "osm"].includes(sourceRaw)) {
    throw new Error("Source must be auto, overture, or osm.");
  }
  if (sourceRaw !== "overture" && city) {
    const known = CRAWL_PLACES.some(
      (place) => place.country === match.name && place.city.toLowerCase() === city.toLowerCase(),
    );
    if (!known) {
      const available = CRAWL_PLACES.filter((place) => place.country === match.name)
        .map((place) => place.city)
        .join(", ");
      throw new Error(`For OpenStreetMap discovery, choose a supported city (${available}) or All cities. Overture can query any locality.`);
    }
  }
  return {
    country: match.name,
    countryCode: match.code,
    city,
    industry,
    target,
    source: sourceRaw,
  };
}

export async function getBulkDiscoveryRuns(limit = 25): Promise<BulkDiscoveryRunRow[]> {
  return query<BulkDiscoveryRunRow>(
    "SELECT * FROM discovery_runs ORDER BY created_at DESC LIMIT ?",
    [Math.max(1, Math.min(limit, 100))],
  );
}

export async function getActiveBulkRun(): Promise<BulkDiscoveryRunRow | null> {
  const rows = await query<BulkDiscoveryRunRow>(
    `SELECT * FROM discovery_runs WHERE status IN ('pending', 'running', 'paused')
     ORDER BY created_at DESC LIMIT 1`,
  );
  return rows[0] ?? null;
}

export async function createBulkDiscoveryRun(input: BulkDiscoveryInput): Promise<BulkDiscoveryRunRow> {
  const normalized = normalizeBulkInput(input);
  const now = nowIso();
  const id = `disc_${randomUUID().slice(0, 12)}`;
  await run(
    `INSERT INTO discovery_runs (
       id, country, country_code, city, industry, target, source, status, job_id,
       discovered, new_businesses, emails_staged, queries, errors, cursor,
       last_error, started_at, finished_at, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?, 'pending', NULL, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, ?, ?)`,
    [
      id,
      normalized.country,
      normalized.countryCode,
      normalized.city,
      normalized.industry,
      normalized.target,
      normalized.source,
      now,
      now,
    ],
  );
  const rows = await query<BulkDiscoveryRunRow>("SELECT * FROM discovery_runs WHERE id = ? LIMIT 1", [id]);
  const created = rows[0];
  if (!created) throw new Error("Could not create bulk discovery run.");
  return created;
}

export async function attachBulkRunJob(runId: string, jobId: string): Promise<void> {
  await run("UPDATE discovery_runs SET job_id = ?, updated_at = ? WHERE id = ?", [jobId, nowIso(), runId]);
}

export async function setBulkRunStatus(
  runId: string,
  status: string,
  patch: { lastError?: string | null; finishedAt?: string | null } = {},
): Promise<void> {
  await run(
    `UPDATE discovery_runs
     SET status = ?,
         last_error = CASE WHEN ? IS NULL THEN last_error ELSE ? END,
         finished_at = COALESCE(?, finished_at),
         started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
         updated_at = ?
     WHERE id = ?`,
    [
      status,
      patch.lastError ?? null,
      patch.lastError ?? null,
      patch.finishedAt ?? null,
      status,
      nowIso(),
      nowIso(),
      runId,
    ],
  );
}

export interface BulkJobContextLike {
  jobId: string;
  deadline: number;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  checkpoint: (patch: { cursor?: string | null; progress?: Record<string, unknown> | null }) => Promise<void>;
  control: () => Promise<"running" | "paused" | "cancelled" | "other">;
}

type BulkJobPayload = {
  mode?: string;
  runId?: string;
  country?: string;
  countryCode?: string;
  city?: string | null;
  industry?: string | null;
  target?: number;
  source?: BulkSource;
};

export interface BulkJobOutcome {
  complete: boolean;
  rescheduleInMs?: number;
  summary: Record<string, unknown>;
}

function osmPlacesFor(country: string, city: string | null) {
  return CRAWL_PLACES.filter(
    (place) =>
      place.country === country &&
      (!city || place.city.toLowerCase() === city.toLowerCase() || place.name.toLowerCase() === city.toLowerCase()),
  );
}

function osmStepsFor(places: ReturnType<typeof osmPlacesFor>, tradeCount: number): number {
  return places.reduce((sum, place) => sum + tilesFor(place.bbox).length * tradeCount, 0);
}

async function updateRunProgress(row: BulkDiscoveryRunRow, totals: {
  discovered: number;
  newBusinesses: number;
  emailsStaged: number;
  queries: number;
  errors: number;
  cursor: string | null;
}): Promise<void> {
  await run(
    `UPDATE discovery_runs
     SET status = 'running',
         discovered = ?, new_businesses = ?, emails_staged = ?, queries = ?, errors = ?,
         cursor = ?, last_error = NULL,
         started_at = COALESCE(started_at, ?), updated_at = ?
     WHERE id = ?`,
    [
      totals.discovered,
      totals.newBusinesses,
      totals.emailsStaged,
      totals.queries,
      totals.errors,
      totals.cursor,
      nowIso(),
      nowIso(),
      row.id,
    ],
  );
}

async function markInterrupted(runId: string, state: "paused" | "cancelled"): Promise<void> {
  await setBulkRunStatus(runId, state, state === "cancelled" ? { finishedAt: nowIso() } : {});
}

export async function runBulkDiscoveryJob(
  ctx: BulkJobContextLike,
  payload: BulkJobPayload,
): Promise<BulkJobOutcome> {
  const runId = (payload.runId ?? "").trim();
  if (!runId) throw new Error("Bulk discovery payload is missing runId.");
  const rows = await query<BulkDiscoveryRunRow>("SELECT * FROM discovery_runs WHERE id = ? LIMIT 1", [runId]);
  const runRow = rows[0];
  if (!runRow) throw new Error("Bulk discovery run was not found.");
  const normalized = normalizeBulkInput({
    country: payload.country ?? runRow.country,
    city: payload.city ?? runRow.city,
    industry: payload.industry ?? runRow.industry,
    target: payload.target ?? runRow.target,
    source: (payload.source ?? runRow.source) as BulkSource,
  });

  await setBulkRunStatus(runId, "running");
  const previousCursor = parseJson<Record<string, unknown>>(runRow.cursor, {});
  const discovered = Number(runRow.discovered ?? 0);
  const newBusinesses = Number(runRow.new_businesses ?? 0);
  const emailsStaged = Number(runRow.emails_staged ?? 0);
  const queries = Number(runRow.queries ?? 0);
  const errors = Number(runRow.errors ?? 0);
  const batchSize = 500;
  const deadline = Math.max(Date.now() + 2_000, ctx.deadline);

  const overtureFiles = await listOvertureParquetFiles();
  let source: "overture" | "osm";
  if (normalized.source === "overture") {
    if (overtureFiles.length === 0) {
      const message = "No local Overture parquet files were found in the Overture data directory. Add Overture files or choose OpenStreetMap.";
      await setBulkRunStatus(runId, "failed", { lastError: message, finishedAt: nowIso() });
      throw new Error(message);
    }
    source = "overture";
  } else if (normalized.source === "osm") {
    source = "osm";
  } else {
    source = overtureFiles.length > 0 ? "overture" : "osm";
  }

  const totals = { discovered, newBusinesses, emailsStaged, queries, errors };
  let cursorText: string | null = runRow.cursor;
  let reason: string | undefined;
  const qualificationMode = await getQualificationMode();

  if (source === "overture") {
    let offset = Math.max(0, Math.floor(Number(previousCursor.offset ?? 0) || 0));
    let exhausted = false;
    while (totals.discovered < normalized.target && Date.now() < deadline - 1_500) {
      const state = await ctx.control();
      if (state === "paused" || state === "cancelled") {
        await markInterrupted(runId, state);
        return { complete: false, summary: { runId, state, ...totals } };
      }
      const remaining = normalized.target - totals.discovered;
      const take = Math.max(1, Math.min(batchSize, remaining));
      const result = await runDailyOvertureDiscovery({
        jobId: ctx.jobId,
        deadline,
        maxRecords: take,
        countryCode: normalized.countryCode,
        city: normalized.city,
        industry: normalized.industry,
        includeWebsites: qualificationMode === "any_legitimate",
        offset,
        log: ctx.log,
      });
      if (result.skipped) {
        reason = result.reason ?? "Overture query skipped.";
        break;
      }
      offset = result.nextOffset;
      totals.discovered += result.businesses;
      totals.newBusinesses += result.newBusinesses;
      totals.emailsStaged += result.emailsStaged;
      totals.queries += 1;
      cursorText = JSON.stringify({ offset, exhausted: result.exhausted });
      await updateRunProgress(runRow, { ...totals, cursor: cursorText });
      await ctx.checkpoint({
        cursor: cursorText,
        progress: {
          runId,
          source,
          offset,
          target: normalized.target,
          discovered: totals.discovered,
          newBusinesses: totals.newBusinesses,
          emailsStaged: totals.emailsStaged,
          queries: totals.queries,
          errors: totals.errors,
        },
      });
      if (result.fetched === 0 || result.exhausted) {
        exhausted = true;
        reason = "All matching records in the local Overture dataset were processed.";
        break;
      }
    }
    if (totals.discovered >= normalized.target) {
      await setBulkRunStatus(runId, "completed", { finishedAt: nowIso() });
      return {
        complete: true,
        summary: { runId, source, targetReached: true, ...totals },
      };
    }
    if (exhausted) {
      await setBulkRunStatus(runId, "completed", { finishedAt: nowIso() });
      return {
        complete: true,
        summary: { runId, source, targetReached: false, exhausted: true, reason, ...totals },
      };
    }
  } else {
    const places = osmPlacesFor(normalized.country, normalized.city);
    if (places.length === 0) {
      const message = "No supported OpenStreetMap city matched the selected country/city.";
      await setBulkRunStatus(runId, "failed", { lastError: message, finishedAt: nowIso() });
      throw new Error(message);
    }
    const trades = normalized.industry
      ? CRAWL_TRADES.filter((trade) => trade.toLowerCase().includes(normalized.industry!.toLowerCase()))
      : CRAWL_TRADES;
    const selectedTrades = trades.length > 0 ? trades : [normalized.industry!];
    const totalSteps = osmStepsFor(places, selectedTrades.length);
    const previousOsm = (previousCursor.osm ?? null) as Partial<DiscoveryCursor> | null;
    const cursor: DiscoveryCursor = {
      tradeIndex: Number.isFinite(previousOsm?.tradeIndex) ? Number(previousOsm?.tradeIndex) : 0,
      placeIndex: Number.isFinite(previousOsm?.placeIndex) ? Number(previousOsm?.placeIndex) : 0,
      tileIndex: Number.isFinite(previousOsm?.tileIndex) ? Number(previousOsm?.tileIndex) : 0,
    };
    let osmQueries = Math.max(0, Math.floor(Number(previousCursor.osmQueries ?? 0) || 0));
    while (totals.discovered < normalized.target && Date.now() < deadline - 2_000 && osmQueries < totalSteps) {
      const state = await ctx.control();
      if (state === "paused" || state === "cancelled") {
        await markInterrupted(runId, state);
        return { complete: false, summary: { runId, state, ...totals } };
      }
      const remaining = normalized.target - totals.discovered;
      const result = await runDailyDiscovery({
        jobId: ctx.jobId,
        cursor,
        deadline,
        places,
        trades: selectedTrades,
        queryBudget: Math.max(1, Math.min(4, totalSteps - osmQueries)),
        maxRecords: Math.max(1, Math.min(500, remaining)),
        saveCursor: async (next) => {
          cursor.tradeIndex = next.tradeIndex;
          cursor.placeIndex = next.placeIndex;
          cursor.tileIndex = next.tileIndex;
          cursorText = JSON.stringify({ osm: cursor, osmQueries });
        },
        log: ctx.log,
        isStopped: async () => Date.now() >= deadline - 2_000,
      });
      totals.discovered += result.ingested;
      totals.newBusinesses += result.newBusinesses;
      totals.emailsStaged += result.emailsStaged;
      totals.queries += result.queries;
      totals.errors += result.errors;
      osmQueries += result.queries;
      cursorText = JSON.stringify({ osm: result.cursor, osmQueries });
      await updateRunProgress(runRow, { ...totals, cursor: cursorText });
      await ctx.checkpoint({
        cursor: cursorText,
        progress: {
          runId,
          source,
          target: normalized.target,
          discovered: totals.discovered,
          newBusinesses: totals.newBusinesses,
          emailsStaged: totals.emailsStaged,
          queries: totals.queries,
          errors: totals.errors,
        },
      });
      if (result.queries === 0 && result.ingested === 0) break;
      if (Date.now() >= deadline - 2_000) break;
      if (osmQueries >= totalSteps) {
        reason = "All matching OpenStreetMap tiles were processed.";
        break;
      }
    }
    if (totals.discovered >= normalized.target) {
      await setBulkRunStatus(runId, "completed", { finishedAt: nowIso() });
      return { complete: true, summary: { runId, source, targetReached: true, ...totals } };
    }
    if (osmQueries >= totalSteps) {
      await setBulkRunStatus(runId, "completed", { finishedAt: nowIso() });
      return {
        complete: true,
        summary: { runId, source, targetReached: false, exhausted: true, reason, ...totals },
      };
    }
  }

  if (totals.discovered >= normalized.target) {
    await setBulkRunStatus(runId, "completed", { finishedAt: nowIso() });
    return { complete: true, summary: { runId, source, targetReached: true, ...totals } };
  }
  ctx.log("info", `Bulk discovery checkpoint: ${totals.discovered}/${normalized.target} processed`, {
    runId,
    source,
    newBusinesses: totals.newBusinesses,
    emailsStaged: totals.emailsStaged,
    errors: totals.errors,
  });
  return {
    complete: false,
    rescheduleInMs: 1_000,
    summary: { runId, source, target: normalized.target, ...totals },
  };
}

export async function bulkDiscoveryStats(): Promise<{
  totalDiscovered: number;
  byCountry: Array<{ country: string; businesses: number; leads: number }>;
  byIndustry: Array<{ tradeKey: string; businesses: number }>;
}> {
  const totalRows = await query<{ value: string }>(
    "SELECT value FROM settings WHERE key = 'discovery_discovered_total' LIMIT 1",
  );
  const countryBusiness = await query<{ country: string | null; n: number }>(
    "SELECT country, COUNT(*) AS n FROM businesses WHERE archived_at IS NULL GROUP BY country",
  );
  const countryLeads = await query<{ country: string | null; n: number }>(
    "SELECT country, COUNT(*) AS n FROM leads WHERE status = 'active' GROUP BY country",
  );
  const industryRows = await query<{ trade_key: string | null; n: number }>(
    `SELECT trade_key, COUNT(*) AS n FROM businesses WHERE archived_at IS NULL
     GROUP BY trade_key ORDER BY n DESC LIMIT 12`,
  );
  const countries = new Map<string, { country: string; businesses: number; leads: number }>();
  for (const row of countryBusiness) {
    const name = row.country?.trim() || "Unknown";
    countries.set(name, { country: name, businesses: Number(row.n ?? 0), leads: 0 });
  }
  for (const row of countryLeads) {
    const name = row.country?.trim() || "Unknown";
    const current = countries.get(name) ?? { country: name, businesses: 0, leads: 0 };
    current.leads += Number(row.n ?? 0);
    countries.set(name, current);
  }
  return {
    totalDiscovered: Number(totalRows[0]?.value ?? 0) || Number(await getSetting("discovery_discovered_total", "0")),
    byCountry: [...countries.values()].sort((a, b) => b.businesses + b.leads - (a.businesses + a.leads)),
    byIndustry: industryRows.map((row) => ({
      tradeKey: row.trade_key ?? "unknown",
      businesses: Number(row.n ?? 0),
    })),
  };
}
