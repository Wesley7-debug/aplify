import { getSetting, setSetting } from "@/lib/db";
import { ingestCandidates, type DiscoveredCandidate, type IngestSummary } from "@/lib/ingest";
import { CRAWL_PLACES, CRAWL_TRADES, type CrawlPlace } from "@/lib/crawler/config";
import { buildTileQuery, queryOverpass, tilesFor, type Bbox, type OverpassElement } from "@/lib/crawler/overpass";
import { firstEmail, normalizeEmail } from "@/lib/osm/email";
import { humanizeCategory, matchAudience, tradeKeyForFilters } from "@/lib/osm/tags";
import { findCountry } from "@/lib/discovery/catalog";

export interface DiscoveryCursor {
  tradeIndex: number;
  placeIndex: number;
  tileIndex: number;
  day?: string;
}

export function countryCodeOf(country: string | null | undefined): string | null {
  if (!country) return null;
  return findCountry(country)?.code ?? null;
}

function normalizeWebsite(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed || /^mailto:/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^www\./i.test(trimmed) || /^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}

function addressOf(tags: Record<string, string>): string | null {
  const parts = [tags["addr:housenumber"], tags["addr:street"], tags["addr:suburb"]].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  return parts.length > 0 ? parts.join(", ") : null;
}

export function osmElementToCandidate(
  element: OverpassElement,
  place: CrawlPlace,
  tradeKey: string,
  fallbackLabel: string,
): DiscoveredCandidate | null {
  const tags = element.tags ?? {};
  const name = (tags.name ?? tags["name:en"] ?? tags.brand ?? tags.operator ?? "").trim();
  if (!name) return null;
  const rawEmail = firstEmail(tags.email ?? tags["contact:email"] ?? "");
  const email = rawEmail ? normalizeEmail(rawEmail) : "";
  const validEmail = email && email.includes("@") ? email : null;
  const phone = (tags.phone ?? tags["contact:phone"] ?? "").trim() || null;
  const address = addressOf(tags);
  return {
    source: "osm",
    sourceRecordId: `${element.type}/${element.id}`,
    sourceLicense: "ODbL-1.0",
    sourceUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
    name,
    category: humanizeCategory(tags, fallbackLabel),
    tradeKey,
    city: place.city,
    region: place.region,
    country: place.country,
    countryCode: countryCodeOf(place.country),
    lat: element.lat ?? element.center?.lat ?? null,
    lon: element.lon ?? element.center?.lon ?? null,
    address,
    phone,
    website: normalizeWebsite(tags.website ?? tags["contact:website"]),
    email: validEmail,
    emailSource: validEmail ? "osm" : null,
  };
}

export async function loadDiscoveryCursor(day: string): Promise<DiscoveryCursor> {
  try {
    const raw = await getSetting("discovery_rotation", "");
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DiscoveryCursor>;
      return {
        tradeIndex: Number.isFinite(parsed.tradeIndex) ? Number(parsed.tradeIndex) : 0,
        placeIndex: Number.isFinite(parsed.placeIndex) ? Number(parsed.placeIndex) : 0,
        tileIndex: Number.isFinite(parsed.tileIndex) ? Number(parsed.tileIndex) : 0,
        day,
      };
    }
  } catch {
    // fall through to default
  }
  return { tradeIndex: 0, placeIndex: 0, tileIndex: 0, day };
}

export async function saveDiscoveryCursor(cursor: DiscoveryCursor): Promise<void> {
  await setSetting("discovery_rotation", JSON.stringify(cursor));
}

export interface DailyDiscoveryOptions {
  jobId?: string | null;
  cursor: DiscoveryCursor;
  /** Restrict a bulk run to a chosen set of places/trades. Defaults to the full rotation. */
  places?: CrawlPlace[];
  trades?: string[];
  deadline: number;
  queryBudget?: number;
  maxRecords?: number;
  saveCursor: (cursor: DiscoveryCursor) => Promise<void>;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  isStopped?: () => Promise<boolean>;
}

export interface DailyDiscoverySummary {
  queries: number;
  scanned: number;
  ingested: number;
  newBusinesses: number;
  emailsStaged: number;
  noWebsite: number;
  errors: number;
  stopped: boolean;
  cursor: DiscoveryCursor;
  tasks: Array<{ trade: string; place: string; tile: string; records: number }>;
}

/**
 * Rotating OSM discovery: advances through (trade, place, tile) combinations
 * using a persistent cursor. Each tile query is checkpointed so a crashed job
 * resumes where it left off; re-running a tile is harmless because ingestion
 * upserts by business identity.
 */
export async function runDailyDiscovery(options: DailyDiscoveryOptions): Promise<DailyDiscoverySummary> {
  const queryBudget = Math.max(1, options.queryBudget ?? 4);
  const maxRecords = Math.max(1, options.maxRecords ?? 120);
  const places = options.places && options.places.length > 0 ? options.places : CRAWL_PLACES;
  const trades = options.trades && options.trades.length > 0 ? options.trades : CRAWL_TRADES;
  const cursor: DiscoveryCursor = { ...options.cursor };
  const summary: DailyDiscoverySummary = {
    queries: 0,
    scanned: 0,
    ingested: 0,
    newBusinesses: 0,
    emailsStaged: 0,
    noWebsite: 0,
    errors: 0,
    stopped: false,
    cursor,
    tasks: [],
  };
  let remainingRecords = maxRecords;

  while (summary.queries < queryBudget && remainingRecords > 0 && Date.now() < options.deadline) {
    if (options.isStopped && (await options.isStopped())) {
      summary.stopped = true;
      break;
    }
    const trade = trades[cursor.tradeIndex % trades.length] ?? trades[0];
    const place = places[cursor.placeIndex % places.length] ?? places[0];
    if (!trade || !place) break;
    const match = matchAudience(trade);
    if (match.filters.length === 0) {
      advanceCursor(cursor, 1, places.length, trades.length);
      await options.saveCursor(cursor);
      continue;
    }
    const tradeKey = tradeKeyForFilters(match.filters);
    const grid = tilesFor(place.bbox);
    const tileIndex = cursor.tileIndex % grid.length;
    const tile = grid[tileIndex] as Bbox;

    try {
      const signal = AbortSignal.timeout(35_000);
      const elements = await queryOverpass(buildTileQuery(match.filters, tile), signal);
      const candidates: DiscoveredCandidate[] = [];
      for (const element of elements) {
        const candidate = osmElementToCandidate(element, place, tradeKey, trade);
        if (candidate) candidates.push(candidate);
      }
      // Prioritise businesses with no official website, then ones with an email.
      candidates.sort((a, b) => {
        const websiteScore = Number(Boolean(a.website)) - Number(Boolean(b.website));
        if (websiteScore !== 0) return websiteScore;
        const emailScore = Number(Boolean(b.email)) - Number(Boolean(a.email));
        return emailScore;
      });
      const batch = candidates.slice(0, remainingRecords);
      if (batch.length > 0) {
        const ingest: IngestSummary = await ingestCandidates(
          batch.map((candidate) => ({ ...candidate, discoveryJobId: options.jobId ?? null })),
        );
        summary.ingested += ingest.businesses;
        summary.newBusinesses += ingest.newBusinesses;
        summary.emailsStaged += ingest.emailsStaged;
        summary.noWebsite += ingest.noWebsite;
        remainingRecords -= batch.length;
      }
      summary.scanned += elements.length;
      summary.tasks.push({
        trade,
        place: place.name,
        tile: `${tileIndex + 1}/${grid.length}`,
        records: batch.length,
      });
      options.log?.("info", `Discovered ${batch.length} ${trade} record(s) in ${place.name} (tile ${tileIndex + 1}/${grid.length})`, {
        scanned: elements.length,
        emailsStaged: summary.emailsStaged,
      });
      summary.queries += 1;
      advanceCursor(cursor, grid.length, places.length, trades.length);
      await options.saveCursor(cursor);
    } catch (error) {
      summary.errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      options.log?.("warn", `Discovery query failed for ${trade} in ${place.name}: ${message}`);
      summary.queries += 1;
      advanceCursor(cursor, grid.length, places.length, trades.length);
      await options.saveCursor(cursor);
    }
  }

  summary.cursor = cursor;
  return summary;
}

function advanceCursor(cursor: DiscoveryCursor, tileCount: number, placeCount: number, tradeCount: number): void {
  cursor.tileIndex += 1;
  if (cursor.tileIndex >= tileCount) {
    cursor.tileIndex = 0;
    cursor.placeIndex += 1;
    if (cursor.placeIndex >= placeCount) {
      cursor.placeIndex = 0;
      cursor.tradeIndex = (cursor.tradeIndex + 1) % tradeCount;
    }
  }
}

export { CRAWL_PLACES, CRAWL_TRADES };
