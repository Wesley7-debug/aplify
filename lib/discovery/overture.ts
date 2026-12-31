import { readdir } from "node:fs/promises";
import path from "node:path";
import { getSetting, setSetting } from "@/lib/db";
import { ingestCandidates, type DiscoveredCandidate } from "@/lib/ingest";
import { normalizeTradeKey } from "@/lib/osm/tags";
import { TRADE_BY_CATEGORY, NON_COMMERCIAL_CATEGORIES } from "@/lib/discovery/categories";

/**
 * Optional daily Overture slice.
 *
 * Only runs when local Overture parquet files exist (for example the files
 * downloaded for `npm run seed:overture`). DuckDB is imported lazily so the app
 * and worker still start on hosts without it. A rotating offset reads a
 * bounded slice per daily run and all candidates go through the same staging
 * ingestion as OSM (emails are never inserted directly into leads).
 */

export interface OvertureDiscoveryOptions {
  jobId?: string | null;
  day?: string;
  deadline: number;
  maxRecords?: number;
  dataDir?: string;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
}

export interface OvertureDiscoverySummary {
  skipped: boolean;
  reason?: string;
  files: number;
  fetched: number;
  businesses: number;
  newBusinesses: number;
  emailsStaged: number;
  noWebsite: number;
  offset: number;
  nextOffset: number;
}

interface DuckDbConnection {
  runAndReadAll(sql: string): Promise<{ getRowObjectsJson(): unknown }>;
  closeSync(): void;
}

interface OvertureRow {
  id: string;
  name: string;
  category: string | null;
  phones: string[] | null;
  emails: string[] | null;
  address: string | null;
  city: string | null;
  region: string | null;
  country: string;
  xmin: number;
  xmax: number;
  ymin: number;
  ymax: number;
  confidence: number | null;
}

const COUNTRY_NAMES: Record<string, string> = {
  NG: "Nigeria",
  US: "United States",
  GB: "United Kingdom",
};

function firstValidEmail(emails: string[] | null): string | null {
  for (const raw of emails ?? []) {
    const value = raw.trim().replace(/^mailto:/i, "").toLowerCase();
    if (value && value.includes("@") && !/\s/.test(value)) return value.slice(0, 254);
  }
  return null;
}

function firstPhone(phones: string[] | null): string | null {
  for (const raw of phones ?? []) {
    const value = raw.trim();
    if (value) return value.slice(0, 80);
  }
  return null;
}

function sqlPath(file: string): string {
  return `'${file.replace(/'/g, "''")}'`;
}

function rowToCandidate(row: OvertureRow, jobId: string | null): DiscoveredCandidate | null {
  const name = row.name?.trim();
  if (!name) return null;
  const countryCode = (row.country || "").toUpperCase();
  const country = COUNTRY_NAMES[countryCode] ?? countryCode;
  const categoryKey = row.category?.trim() || null;
  const city = row.city?.trim() || row.region?.trim() || null;
  const region = row.region?.trim() || city;
  const lat = (Number(row.ymin) + Number(row.ymax)) / 2;
  const lon = (Number(row.xmin) + Number(row.xmax)) / 2;
  const email = firstValidEmail(row.emails);
  return {
    source: "overture",
    sourceRecordId: row.id,
    sourceLicense: "CDLA-Permissive-2.0",
    sourceUrl: "https://explore.overturemaps.org/",
    name,
    category: categoryKey ? categoryKey.replace(/[_:]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "Business",
    tradeKey: categoryKey ? (TRADE_BY_CATEGORY[categoryKey] ?? normalizeTradeKey(categoryKey)) : "business",
    city,
    region,
    country,
    countryCode: countryCode || null,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    address: row.address?.trim() || null,
    phone: firstPhone(row.phones),
    website: null,
    email,
    emailSource: email ? "overture" : null,
    discoveryJobId: jobId,
  };
}

function candidateLimit(): number {
  return 280;
}

export async function listOvertureParquetFiles(dataDir = process.env.OVERTURE_DATA_DIR || "data"): Promise<string[]> {
  try {
    const entries = await readdir(path.resolve(/*turbopackIgnore: true*/ dataDir));
    return entries
      .filter((entry) => /^overture.*\.parquet$/i.test(entry))
      .sort()
      .map((entry) => path.resolve(dataDir, entry));
  } catch {
    return [];
  }
}

export async function runDailyOvertureDiscovery(
  options: OvertureDiscoveryOptions,
): Promise<OvertureDiscoverySummary> {
  const files = await listOvertureParquetFiles(options.dataDir);
  const offset = Math.max(0, Math.floor(Number(await getSetting("overture_offset", "0")) || 0));
  const maxRecords = Math.max(1, Math.min(options.maxRecords ?? 150, candidateLimit()));

  const base: OvertureDiscoverySummary = {
    skipped: true,
    files: files.length,
    fetched: 0,
    businesses: 0,
    newBusinesses: 0,
    emailsStaged: 0,
    noWebsite: 0,
    offset,
    nextOffset: offset,
  };
  if (files.length === 0) {
    return { ...base, reason: "No local Overture parquet files found." };
  }
  if (Date.now() >= options.deadline) {
    return { ...base, reason: "Discovery deadline reached before Overture query." };
  }

  let connection: DuckDbConnection | null = null;
  try {
    const { DuckDBConnection } = await import("@duckdb/node-api");
    const created = await DuckDBConnection.create();
    connection = created as unknown as DuckDbConnection;
    if (!connection) throw new Error("DuckDB connection unavailable.");

    const excluded = NON_COMMERCIAL_CATEGORIES.map((category) => `'${category}'`).join(", ");
    const parquet = files.map(sqlPath).join(", ");
    const sql = `
      WITH candidates AS (
        SELECT
          id,
          names.primary AS name,
          basic_category AS category,
          phones,
          emails,
          addresses[1].freeform AS address,
          addresses[1].locality AS city,
          addresses[1].region AS region,
          addresses[1].country AS country,
          bbox.xmin AS xmin,
          bbox.xmax AS xmax,
          bbox.ymin AS ymin,
          bbox.ymax AS ymax,
          confidence,
          row_number() OVER (PARTITION BY id ORDER BY confidence DESC) AS rn
        FROM read_parquet([${parquet}], union_by_name = true)
        WHERE (
            (addresses[1].country = 'NG' AND bbox.xmin >= 2.6 AND bbox.xmax <= 14.7
             AND bbox.ymin >= 4.2 AND bbox.ymax <= 13.9)
            OR (addresses[1].country = 'US' AND bbox.xmin >= -125 AND bbox.xmax <= -66
                AND bbox.ymin >= 24 AND bbox.ymax <= 50)
            OR (addresses[1].country = 'GB' AND bbox.xmin >= -8 AND bbox.xmax <= 2
                AND bbox.ymin >= 49 AND bbox.ymax <= 61)
          )
          AND names.primary IS NOT NULL
          AND basic_category IS NOT NULL
          AND basic_category NOT IN (${excluded})
          AND coalesce(len(websites), 0) = 0
      )
      SELECT id, name, category, phones, emails, address, city, region, country,
             xmin, xmax, ymin, ymax, confidence
      FROM candidates
      WHERE rn = 1
      ORDER BY confidence DESC NULLS LAST, id ASC
      LIMIT ${maxRecords} OFFSET ${offset}
    `;
    const reader = await connection.runAndReadAll(sql);
    const rows = reader.getRowObjectsJson() as unknown as OvertureRow[];
    const candidates: DiscoveredCandidate[] = [];
    for (const row of rows) {
      const candidate = rowToCandidate(row, options.jobId ?? null);
      if (candidate) candidates.push(candidate);
    }

    let ingest = { businesses: 0, newBusinesses: 0, emailsStaged: 0, noWebsite: 0 };
    if (candidates.length > 0) {
      ingest = await ingestCandidates(candidates);
    }
    const nextOffset = rows.length < maxRecords ? 0 : offset + rows.length;
    await setSetting("overture_offset", String(nextOffset));

    const summary: OvertureDiscoverySummary = {
      skipped: false,
      files: files.length,
      fetched: rows.length,
      businesses: ingest.businesses,
      newBusinesses: ingest.newBusinesses,
      emailsStaged: ingest.emailsStaged,
      noWebsite: ingest.noWebsite,
      offset,
      nextOffset,
    };
    options.log?.("info", `Overture discovery fetched ${rows.length} record(s) from ${files.length} local parquet file(s)`, {
      ingested: ingest.businesses,
      emailsStaged: ingest.emailsStaged,
      nextOffset,
    });
    return summary;
  } finally {
    try {
      connection?.closeSync();
    } catch {
      // Ignore close failure; the query result was already read.
    }
  }
}
