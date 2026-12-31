import { createHash } from "node:crypto";
import { batch, incrementSetting, nowIso, normalizeBusinessKey, query, type Statement } from "@/lib/db";
import { normalizeEmailAddress } from "@/lib/verification/validate";
import { normalizeTradeKey } from "@/lib/osm/tags";

/**
 * Canonical ingestion for discovered businesses.
 *
 * Businesses are stored with source/website evidence only. Emails NEVER touch
 * the qualified leads table here: they are written to the staging
 * email_verification_queue and must pass both verification stages.
 */

export interface DiscoveredCandidate {
  source: string;
  sourceRecordId?: string | null;
  sourceLicense?: string | null;
  sourceUrl: string;
  name: string;
  category?: string | null;
  tradeKey?: string | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  countryCode?: string | null;
  lat?: number | null;
  lon?: number | null;
  address?: string | null;
  phone?: string | null;
  website?: string | null;
  email?: string | null;
  emailSource?: string | null;
  discoveryJobId?: string | null;
}

export function businessIdForKey(businessKey: string): string {
  return `biz_${createHash("sha1").update(businessKey).digest("hex").slice(0, 24)}`;
}

export interface IngestSummary {
  businesses: number;
  newBusinesses: number;
  emailsStaged: number;
  noWebsite: number;
}

function clean(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

function normalizeWebsite(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  if (!trimmed || /^mailto:/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed.slice(0, 500);
  if (/^www\./i.test(trimmed) || /^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(trimmed)) {
    return `https://${trimmed}`.slice(0, 500);
  }
  return null;
}

export async function ingestCandidates(rows: DiscoveredCandidate[]): Promise<IngestSummary> {
  const summary: IngestSummary = { businesses: 0, newBusinesses: 0, emailsStaged: 0, noWebsite: 0 };
  const now = nowIso();

  const prepared = rows
    .map((row) => {
      const name = clean(row.name);
      if (!name) return null;
      const city = clean(row.city);
      const country = clean(row.country);
      const website = normalizeWebsite(row.website);
      const businessKey = normalizeBusinessKey(name, city, country);
      if (!businessKey) return null;
      const tradeKey = row.tradeKey ? normalizeTradeKey(row.tradeKey) : null;
      const rawEmail = normalizeEmailAddress(row.email ?? "");
      const email = rawEmail && rawEmail.length <= 254 && rawEmail.includes("@") ? rawEmail : null;
      return {
        id: businessIdForKey(businessKey),
        businessKey,
        source: clean(row.source) ?? "osm",
        sourceRecordId: clean(row.sourceRecordId),
        sourceLicense: clean(row.sourceLicense),
        sourceUrl: row.sourceUrl,
        name,
        category: clean(row.category),
        tradeKey,
        city,
        region: clean(row.region),
        country,
        countryCode: clean(row.countryCode),
        lat: typeof row.lat === "number" && Number.isFinite(row.lat) ? row.lat : null,
        lon: typeof row.lon === "number" && Number.isFinite(row.lon) ? row.lon : null,
        website,
        email,
        emailSource: clean(row.emailSource) ?? (email ? clean(row.source) : null),
        discoveryJobId: clean(row.discoveryJobId),
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);

  for (let offset = 0; offset < prepared.length; offset += 100) {
    const chunk = prepared.slice(offset, offset + 100);
    const existingBefore = await query<{ business_key: string; id: string }>(
      `SELECT business_key, id FROM businesses WHERE business_key IN (${chunk.map(() => "?").join(",")})`,
      chunk.map((row) => row.businessKey),
    );
    const existingKeys = new Set(existingBefore.map((row) => row.business_key));

    const businessStatements: Statement[] = chunk.map((row) => {
      const initialStatus = row.website ? "unverified" : "no_website";
      const evidence = row.website
        ? null
        : JSON.stringify({ rule: "source_absent", source: row.source, checkedAt: now });
      return {
        sql: `INSERT INTO businesses (
          id, business_key, source, source_record_id, source_license, source_url,
          name, category, trade_key, city, region, country, country_code, lat, lon,
          website, website_status, website_evidence, website_checked_at,
          discovery_job_id, discovered_at, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(business_key) DO UPDATE SET
          source = excluded.source,
          source_record_id = COALESCE(excluded.source_record_id, businesses.source_record_id),
          source_license = COALESCE(excluded.source_license, businesses.source_license),
          source_url = excluded.source_url,
          name = excluded.name,
          category = COALESCE(excluded.category, businesses.category),
          trade_key = COALESCE(excluded.trade_key, businesses.trade_key),
          city = COALESCE(excluded.city, businesses.city),
          region = COALESCE(excluded.region, businesses.region),
          country = COALESCE(excluded.country, businesses.country),
          country_code = COALESCE(excluded.country_code, businesses.country_code),
          lat = COALESCE(excluded.lat, businesses.lat),
          lon = COALESCE(excluded.lon, businesses.lon),
          website = CASE WHEN excluded.website IS NOT NULL THEN excluded.website ELSE businesses.website END,
          website_status = CASE
            WHEN excluded.website IS NOT NULL AND businesses.website_status = 'no_website' THEN 'unverified'
            WHEN excluded.website IS NULL AND businesses.website IS NULL AND businesses.website_status = 'unverified' THEN 'no_website'
            ELSE businesses.website_status
          END,
          website_evidence = CASE
            WHEN excluded.website IS NOT NULL AND businesses.website_status = 'no_website' THEN NULL
            WHEN excluded.website IS NULL AND businesses.website IS NULL AND businesses.website_status = 'unverified' THEN excluded.website_evidence
            ELSE businesses.website_evidence
          END,
          website_checked_at = CASE
            WHEN excluded.website IS NOT NULL AND businesses.website_status = 'no_website' THEN NULL
            ELSE businesses.website_checked_at
          END,
          enrichment_status = CASE
            WHEN excluded.website IS NOT NULL AND excluded.website <> COALESCE(businesses.website, '') THEN 'pending'
            ELSE businesses.enrichment_status
          END,
          enrichment_checked_at = CASE
            WHEN excluded.website IS NOT NULL AND excluded.website <> COALESCE(businesses.website, '') THEN NULL
            ELSE businesses.enrichment_checked_at
          END,
          site_pages_checked = CASE
            WHEN excluded.website IS NOT NULL AND excluded.website <> COALESCE(businesses.website, '') THEN 0
            ELSE businesses.site_pages_checked
          END,
          discovery_job_id = COALESCE(excluded.discovery_job_id, businesses.discovery_job_id),
          updated_at = excluded.updated_at`,
        args: [
          row.id,
          row.businessKey,
          row.source,
          row.sourceRecordId,
          row.sourceLicense,
          row.sourceUrl,
          row.name,
          row.category,
          row.tradeKey,
          row.city,
          row.region,
          row.country,
          row.countryCode,
          row.lat,
          row.lon,
          row.website,
          initialStatus,
          evidence,
          row.website ? null : now,
          row.discoveryJobId,
          now,
          now,
          now,
        ],
      };
    });
    await batch(businessStatements);

    const ids = await query<{ business_key: string; id: string }>(
      `SELECT business_key, id FROM businesses WHERE business_key IN (${chunk.map(() => "?").join(",")})`,
      chunk.map((row) => row.businessKey),
    );
    const idByKey = new Map(ids.map((row) => [row.business_key, row.id]));
    const queueStatements: Statement[] = [];
    const seenBusinesses = new Set<string>();
    const seenNewBusinesses = new Set<string>();
    const seenNoWebsite = new Set<string>();
    for (const row of chunk) {
      const businessId = idByKey.get(row.businessKey);
      if (!businessId) continue;
      if (!seenBusinesses.has(row.businessKey)) {
        seenBusinesses.add(row.businessKey);
        summary.businesses += 1;
        if (!existingKeys.has(row.businessKey)) {
          seenNewBusinesses.add(row.businessKey);
          summary.newBusinesses += 1;
        }
        if (!row.website) {
          seenNoWebsite.add(row.businessKey);
          summary.noWebsite += 1;
        }
      }
      if (row.email) {
        queueStatements.push({
          sql: `INSERT OR IGNORE INTO email_verification_queue
            (business_id, email, email_domain, source, source_url, priority, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?)`,
          args: [
            businessId,
            row.email,
            row.email.split("@")[1] ?? "",
            row.emailSource ?? row.source,
            row.sourceUrl,
            row.website ? 0 : 5,
            now,
            now,
          ],
        });
      }
    }
    if (queueStatements.length > 0) {
      const before = await query<{ n: number }>("SELECT COUNT(*) AS n FROM email_verification_queue");
      await batch(queueStatements);
      const after = await query<{ n: number }>("SELECT COUNT(*) AS n FROM email_verification_queue");
      summary.emailsStaged += Math.max(0, Number(after[0]?.n ?? 0) - Number(before[0]?.n ?? 0));
    }
  }

  if (summary.newBusinesses > 0) {
    await incrementSetting("discovery_discovered_total", summary.newBusinesses);
  }
  return summary;
}

export async function ingestCandidate(row: DiscoveredCandidate): Promise<IngestSummary> {
  return ingestCandidates([row]);
}
