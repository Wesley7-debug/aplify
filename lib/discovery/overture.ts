import { readdir } from "node:fs/promises";
import path from "node:path";
import { getSetting, setSetting } from "@/lib/db";
import { ingestCandidates, type DiscoveredCandidate } from "@/lib/ingest";
import { normalizeTradeKey, tradeKeyForAudience } from "@/lib/osm/tags";
import { TRADE_BY_CATEGORY, NON_COMMERCIAL_CATEGORIES, categoriesForTrade } from "@/lib/discovery/categories";
import { countryNameForCode } from "@/lib/discovery/catalog";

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
  /** Bulk filters. Omit for the rotating daily slice. */
  countryCode?: string | null;
  city?: string | null;
  industry?: string | null;
  /** Multi-value discovery filters used by the scheduled cycle. */
  countryCodes?: string[] | null;
  industries?: string[] | null;
  /** When true, businesses with official websites are included for website/contact research. */
  includeWebsites?: boolean;
  /** Explicit pagination offset used by bulk jobs (kept out of the daily cursor setting). */
  offset?: number;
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
  exhausted: boolean;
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
  websites: string[] | null;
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

function firstValidWebsite(websites: string[] | null): string | null {
  for (const raw of websites ?? []) {
    const value = raw.trim();
    if (!value || /^mailto:/i.test(value)) continue;
    if (/^https?:\/\//i.test(value)) return value.slice(0, 500);
    if (/^www\./i.test(value) || /^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(value)) return `https://${value}`.slice(0, 500);
  }
  return null;
}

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

function sqlLiteral(value: string): string {
  return `'${value.replace(/\u0000/g, "").replace(/'/g, "''")}'`;
}

function rowToCandidate(row: OvertureRow, jobId: string | null): DiscoveredCandidate | null {
  const name = row.name?.trim();
  if (!name) return null;
  const countryCode = (row.country || "").toUpperCase();
  const country = countryNameForCode(countryCode);
  const categoryKey = row.category?.trim() || null;
  const city = row.city?.trim() || row.region?.trim() || null;
  const region = row.region?.trim() || city;
  const lat = (Number(row.ymin) + Number(row.ymax)) / 2;
  const lon = (Number(row.xmin) + Number(row.xmax)) / 2;
  const email = firstValidEmail(row.emails);
  const website = firstValidWebsite(row.websites);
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
    website,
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
      .filter((entry) => /^overture-\d+\.parquet$/i.test(entry))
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
  const explicitOffset = typeof options.offset === "number" && Number.isFinite(options.offset)
    ? Math.max(0, Math.floor(options.offset))
    : null;
  const offset = explicitOffset ?? Math.max(0, Math.floor(Number(await getSetting("overture_offset", "0")) || 0));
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
    exhausted: false,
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
    const filters: string[] = [
      "names.primary IS NOT NULL",
      `basic_category NOT IN (${excluded})`,
    ];
    if (!options.includeWebsites) filters.push("coalesce(len(websites), 0) = 0");
    const countryCodeSet = new Set<string>();
    if (options.countryCode?.trim()) countryCodeSet.add(options.countryCode.trim().toUpperCase());
    for (const raw of options.countryCodes ?? []) {
      const code = (raw ?? "").trim().toUpperCase();
      if (code) countryCodeSet.add(code);
    }
    if (countryCodeSet.size > 0) {
      for (const code of countryCodeSet) {
        if (!/^[A-Z]{2}$/.test(code)) throw new Error("Unsupported country code.");
      }
      filters.push(`addresses[1].country IN (${[...countryCodeSet].map(sqlLiteral).join(", ")})`);
    }
    const city = (options.city ?? "").trim();
    if (city) {
      filters.push(`upper(coalesce(addresses[1].locality, '')) = upper(${sqlLiteral(city)})`);
    }
    const industrySet = new Set<string>();
    if (options.industry?.trim()) industrySet.add(options.industry.trim());
    for (const raw of options.industries ?? []) {
      const value = (raw ?? "").trim();
      if (value) industrySet.add(value);
    }
    if (industrySet.size > 0) {
      const clauses: string[] = [];
      for (const industry of industrySet) {
        const tradeKey = tradeKeyForAudience(industry);
        const categories = categoriesForTrade(tradeKey);
        if (categories.length > 0) {
          clauses.push(`basic_category IN (${categories.map(sqlLiteral).join(", ")})`);
        } else {
          clauses.push(`lower(coalesce(basic_category, '')) LIKE ${sqlLiteral(`%${industry.toLowerCase()}%`)}`);
        }
      }
      filters.push(`(${clauses.join(" OR ")})`);
    }
    const sql = `
      WITH candidates AS (
        SELECT
          id,
          names.primary AS name,
          basic_category AS category,
          phones,
          emails,
          websites,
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
        WHERE addresses[1].country IS NOT NULL
          AND basic_category IS NOT NULL
          AND ${filters.join(" AND ")}
      )
      SELECT id, name, category, phones, emails, websites, address, city, region, country,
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
    const exhausted = rows.length < maxRecords;
    const nextOffset = exhausted ? offset + rows.length : offset + rows.length;
    if (explicitOffset === null) {
      await setSetting("overture_offset", String(exhausted ? 0 : nextOffset));
    }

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
      exhausted,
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
