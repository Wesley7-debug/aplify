import { batch, incrementSetting, nowIso, query, run, type Statement } from "@/lib/db";

/**
 * Website evidence rules.
 *
 * A business qualifies for "no official website" outreach when:
 *  - its source records publish no website at all; or
 *  - the published URL is only a social/directory profile; or
 *  - the published URL cannot be reached / is parked (dead or placeholder site).
 *
 * A reachable website is recorded as `has_website` and disqualifies the lead.
 */

const SOCIAL_HOSTS = [
  "facebook.com",
  "fb.com",
  "instagram.com",
  "linkedin.com",
  "twitter.com",
  "x.com",
  "tiktok.com",
  "youtube.com",
  "wa.me",
  "whatsapp.com",
  "linktr.ee",
  "linktree.com",
  "sites.google.com",
  "google.com",
  "maps.google.com",
  "goo.gl",
  "business.site",
  "wixsite.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "pinterest.com",
];

const PARKED_PATTERNS = [
  /domain (?:is )?for sale/i,
  /buy this domain/i,
  /this domain (?:is|may be) (?:for sale|parked)/i,
  /parked (?:free|domain)/i,
  /sedoparking/i,
  /afternic/i,
  /hugedomains/i,
  /godaddy\.com\/domainsearch/i,
];

export interface WebsiteEvidence {
  rule: string;
  url?: string;
  httpStatus?: number;
  error?: string;
  checkedAt: string;
}

export interface WebsiteClassification {
  status: "no_website" | "has_website";
  evidence: WebsiteEvidence;
}

function isSocialOrProfile(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return SOCIAL_HOSTS.some((social) => host === social || host.endsWith(`.${social}`));
}

const DEFAULT_TIMEOUT_MS = Number(process.env.WEBSITE_PROBE_TIMEOUT_MS || 8000);

export async function classifyWebsite(
  website: string | null,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; checkedAt?: string } = {},
): Promise<WebsiteClassification> {
  const checkedAt = options.checkedAt ?? nowIso();
  if (!website || !website.trim()) {
    return { status: "no_website", evidence: { rule: "source_absent", checkedAt } };
  }
  const rawWebsite = website.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawWebsite) && !/^https?:\/\//i.test(rawWebsite)) {
    return { status: "no_website", evidence: { rule: "non_http_website_url", url: website, checkedAt } };
  }
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(rawWebsite) ? rawWebsite : `https://${rawWebsite}`);
  } catch {
    return { status: "no_website", evidence: { rule: "invalid_website_url", url: website, checkedAt } };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { status: "no_website", evidence: { rule: "non_http_website_url", url: website, checkedAt } };
  }
  if (isSocialOrProfile(url)) {
    return {
      status: "no_website",
      evidence: { rule: "social_profile_only", url: website, checkedAt },
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const response = await fetchImpl(url.href, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; AplifyBot/2.0; website evidence check)",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const status = response.status;
    let body = "";
    try {
      const reader = response.body?.getReader();
      if (reader) {
        let size = 0;
        const decoder = new TextDecoder();
        while (size < 8000) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value ? value.slice(0, 8000 - size) : new Uint8Array();
          size += chunk.byteLength;
          body += decoder.decode(chunk, { stream: true });
        }
        await reader.cancel().catch(() => undefined);
      }
    } catch {
      // body inspection is best-effort
    }
    if (status < 400) {
      if (PARKED_PATTERNS.some((pattern) => pattern.test(body))) {
        return {
          status: "no_website",
          evidence: { rule: "parked_domain", url: url.href, httpStatus: status, checkedAt },
        };
      }
      return {
        status: "has_website",
        evidence: { rule: "website_responds", url: url.href, httpStatus: status, checkedAt },
      };
    }
    return {
      status: "no_website",
      evidence: {
        rule: "website_unreachable",
        url: url.href,
        httpStatus: status,
        checkedAt,
      },
    };
  } catch (error) {
    return {
      status: "no_website",
      evidence: {
        rule: "website_unreachable",
        url: url.href,
        error: error instanceof Error ? error.message : String(error),
        checkedAt,
      },
    };
  }
}

export async function qualifyBusinessWebsite(businessId: string): Promise<WebsiteClassification | null> {
  const rows = await query<{
    id: string;
    name: string;
    website: string | null;
    website_status: string;
  }>("SELECT id, name, website, website_status FROM businesses WHERE id = ? LIMIT 1", [businessId]);
  const business = rows[0];
  if (!business) return null;
  if (business.website_status === "has_website" || business.website_status === "no_website") {
    return null;
  }
  const result = await classifyWebsite(business.website);
  const now = nowIso();
  if (result.status === "has_website") {
    // Disqualified businesses are removed from staging entirely. Pending
    // unverified addresses are rejected without retaining the email address.
    const pending = await query<{ id: number }>(
      "SELECT id FROM email_verification_queue WHERE business_id = ? AND final_status = 'pending'",
      [businessId],
    );
    const statements: Statement[] = [];
    for (const row of pending) {
      statements.push({
        sql: `INSERT INTO verification_rejections
          (business_id, business_name, stage, reason, detail, created_at)
          VALUES (?, ?, 1, 'business_has_official_website', ?, ?)`,
        args: [businessId, business.name, result.evidence.rule, now],
      });
      statements.push({
        sql: "DELETE FROM email_verification_queue WHERE id = ?",
        args: [row.id],
      });
    }
    statements.push({
      sql: "DELETE FROM businesses WHERE id = ?",
      args: [businessId],
    });
    await batch(statements);
    if (pending.length > 0) await incrementSetting("verification_rejected_total", pending.length);
    return result;
  }
  await run(
    `UPDATE businesses
     SET website_status = ?, website_evidence = ?, website_checked_at = ?, updated_at = ?
     WHERE id = ?`,
    [result.status, JSON.stringify(result.evidence), now, now, businessId],
  );
  return result;
}

export async function qualifyPendingWebsites(options: {
  limit?: number;
  deadline?: number;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ processed: number; hasWebsite: number; noWebsite: number; remaining: number }> {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 10));
  const rows = await query<{ id: string }>(
    `SELECT id FROM businesses
     WHERE website_status = 'unverified'
     ORDER BY created_at ASC LIMIT ?`,
    [limit],
  );
  let processed = 0;
  let hasWebsite = 0;
  let noWebsite = 0;
  let cursor = 0;
  const deadline = options.deadline ?? Date.now() + 60_000;

  const worker = async () => {
    while (cursor < rows.length && Date.now() < deadline) {
      const row = rows[cursor];
      cursor += 1;
      if (!row) break;
      try {
        const result = await qualifyBusinessWebsite(row.id);
        if (result?.status === "has_website") hasWebsite += 1;
        else if (result?.status === "no_website") noWebsite += 1;
      } catch {
        // leave unverified for a later retry
      }
      processed += 1;
      options.onProgress?.(processed, rows.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(rows.length, 1)) }, () => worker()));
  const remainingRows = await query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM businesses WHERE website_status = 'unverified'",
  );
  return {
    processed,
    hasWebsite,
    noWebsite,
    remaining: Number(remainingRows[0]?.n ?? 0),
  };
}
