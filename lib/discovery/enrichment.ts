import { nowIso, query, run, batch, type Statement } from "@/lib/db";
import { getQualificationMode } from "@/lib/autonomy";
import { checkEmailJunk, normalizeEmailAddress, validateEmailSyntax } from "@/lib/verification/validate";

/**
 * Respectful public contact-page research.
 *
 * Only fetches a business' published website (already present in the public
 * source record), checks robots.txt, stays on the same site, limits pages and
 * bytes, and extracts public business addresses. It never uses search-engine
 * scraping, never bypasses access controls, and does not guess addresses.
 */

const USER_AGENT = "AplifyBot/3.0 (+public business contact research; respects robots.txt)";
const MAX_BYTES = 350_000;
const MAX_CONTACT_PAGES = 3;
const CONTACT_PATTERN = /(contact|about|impressum|kontakt|contacto|contatti|contattaci|contato|kontakty|kapcsolat|get-in-touch|reach-us|team|company)/i;
const SKIP_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|rar|docx?|xlsx?|pptx?|mp4|mp3|woff2?)(?:$|\?)/i;
const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

export interface FoundEmail {
  email: string;
  sourceUrl: string;
}

export interface ContactDiscoveryResult {
  pagesChecked: number;
  emails: FoundEmail[];
  robotsBlocked: boolean;
  errors: string[];
}

interface RobotsRules {
  disallow: string[];
  allow: string[];
  crawlDelaySeconds: number | null;
}

function parseRobots(robotsText: string, agent = "aplifybot"): RobotsRules {
  const rules: RobotsRules = { disallow: [], allow: [], crawlDelaySeconds: null };
  let applies = false;
  let sawSpecificGroup = false;
  const lines = robotsText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const [rawKey, ...rest] = line.split(":");
    const key = rawKey?.trim().toLowerCase() ?? "";
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      const ua = value.toLowerCase();
      if (ua === "*") {
        if (!applies) applies = true;
      } else if (agent.includes(ua) || ua.includes(agent)) {
        applies = true;
        sawSpecificGroup = true;
      } else if (sawSpecificGroup) {
        applies = false;
      }
      continue;
    }
    if (!applies) continue;
    if (key === "disallow" && value) rules.disallow.push(value);
    else if (key === "allow" && value) rules.allow.push(value);
    else if (key === "crawl-delay") {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) rules.crawlDelaySeconds = Math.min(parsed, 10);
    }
  }
  return rules;
}

function robotsAllows(rules: RobotsRules, pathname: string): boolean {
  let best: { length: number; allow: boolean } | null = null;
  for (const rule of rules.disallow) {
    if (rule === "/" || pathname.startsWith(rule.replace(/\*.*$/, ""))) {
      if (!best || rule.length > best.length) best = { length: rule.length, allow: false };
    }
  }
  for (const rule of rules.allow) {
    if (pathname.startsWith(rule.replace(/\*.*$/, ""))) {
      if (!best || rule.length > best.length) best = { length: rule.length, allow: true };
    }
  }
  return best ? best.allow : true;
}

async function readLimitedText(response: Response, limit = MAX_BYTES): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, limit);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = limit - size;
      const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
      text += decoder.decode(chunk, { stream: true });
      size += chunk.byteLength;
      if (value.byteLength > remaining) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

async function fetchText(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs = 8_000,
): Promise<{ ok: boolean; status: number; text: string; contentType: string; finalUrl: string }> {
  const response = await fetchImpl(url, {
    redirect: "follow",
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const text = response.ok ? await readLimitedText(response) : "";
  return { ok: response.ok, status: response.status, text, contentType, finalUrl: response.url || url };
}

function normalizeSiteHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

function hostOf(url: URL): string {
  return normalizeSiteHost(url.hostname);
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#64;|&#x40;/gi, "@")
    .replace(/&commat;/gi, "@")
    .replace(/&#46;|&#x2e;/gi, ".")
    .replace(/&period;/gi, ".")
    .replace(/&amp;/gi, "&");
}

export function extractEmailsFromHtml(html: string, sourceUrl: string): FoundEmail[] {
  const decoded = decodeHtmlEntities(html);
  const found = new Map<string, string>();
  const candidates: Array<{ raw: string; href: boolean }> = [];
  for (const match of decoded.matchAll(/href\s*=\s*["']mailto:([^"'?#]+)[^"']*["']/gi)) {
    let raw = match[1] ?? "";
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep raw
    }
    candidates.push({ raw, href: true });
  }
  for (const match of decoded.matchAll(EMAIL_PATTERN)) {
    candidates.push({ raw: match[0], href: false });
  }
  for (const candidate of candidates) {
    const normalized = normalizeEmailAddress(candidate.raw);
    if (!normalized || !normalized.includes("@")) continue;
    const [local, domain] = normalized.split("@");
    if (!local || !domain) continue;
    if (/\.(png|jpe?g|gif|webp|svg|css|js)$/i.test(domain)) continue;
    if (/^(?:example|test|domain)\./i.test(domain)) continue;
    if (local.length > 64 || domain.length > 253) continue;
    if (normalized.length > 254) continue;
    const syntax = validateEmailSyntax(normalized);
    if (!syntax.valid) continue;
    const junk = checkEmailJunk(normalized);
    if (junk.junk) continue;
    if (!found.has(normalized)) found.set(normalized, sourceUrl);
    if (found.size >= 3) break;
  }
  return [...found.entries()].map(([email, sourceUrlFound]) => ({ email, sourceUrl: sourceUrlFound }));
}

function extractContactLinks(html: string, baseUrl: URL): string[] {
  const baseHost = hostOf(baseUrl);
  const links: Array<{ url: string; score: number }> = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = (match[1] ?? "").trim();
    if (!href || href.startsWith("#") || /^(?:mailto|tel|javascript):/i.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/i.test(url.protocol)) continue;
    if (hostOf(url) !== baseHost) continue;
    if (SKIP_EXTENSIONS.test(url.pathname)) continue;
    const haystack = `${url.pathname} ${(match[2] ?? "").replace(/<[^>]*>/g, " ")}`.toLowerCase();
    if (!CONTACT_PATTERN.test(haystack)) continue;
    url.hash = "";
    const normalized = url.href.replace(/\/$/, "");
    if (normalized === baseUrl.href.replace(/\/$/, "") || seen.has(normalized)) continue;
    seen.add(normalized);
    const score = /contact|kontakt|contacto|contatti|contato|impressum/i.test(haystack) ? 2 : 1;
    links.push({ url: normalized, score });
  }
  return links
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CONTACT_PAGES)
    .map((link) => link.url);
}

export async function discoverBusinessContactEmails(
  websiteUrl: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ContactDiscoveryResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const result: ContactDiscoveryResult = { pagesChecked: 0, emails: [], robotsBlocked: false, errors: [] };
  let parsed: URL;
  try {
    parsed = new URL(websiteUrl);
    if (!/^https?:$/i.test(parsed.protocol)) throw new Error("Only http(s) websites are supported.");
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }
  const origin = parsed.origin;
  const baseHost = hostOf(parsed);
  let rules: RobotsRules = { disallow: [], allow: [], crawlDelaySeconds: null };
  try {
    const robots = await fetchText(fetchImpl, `${origin}/robots.txt`, options.timeoutMs ?? 6_000);
    if (robots.ok) rules = parseRobots(robots.text);
    else if (robots.status >= 500) {
      result.robotsBlocked = true;
      result.errors.push(`robots.txt unavailable (HTTP ${robots.status})`);
      return result;
    }
  } catch (error) {
    // Be conservative when robots.txt cannot be retrieved.
    result.robotsBlocked = true;
    result.errors.push(`robots.txt error: ${error instanceof Error ? error.message : String(error)}`);
    return result;
  }
  if (!robotsAllows(rules, `${parsed.pathname}${parsed.search}`)) {
    result.robotsBlocked = true;
    result.errors.push("Homepage disallowed by robots.txt");
    return result;
  }
  const crawlDelaySeconds = rules.crawlDelaySeconds ?? 0;
  if (crawlDelaySeconds > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, crawlDelaySeconds * 1000)));
  }

  let homepage: Awaited<ReturnType<typeof fetchText>>;
  try {
    homepage = await fetchText(fetchImpl, parsed.href, options.timeoutMs ?? 8_000);
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }
  if (!homepage.ok) {
    result.errors.push(`Homepage returned HTTP ${homepage.status}`);
    return result;
  }
  result.pagesChecked += 1;
  if (/html|text/i.test(homepage.contentType) || homepage.contentType === "") {
    for (const email of extractEmailsFromHtml(homepage.text, homepage.finalUrl)) {
      if (!result.emails.some((entry) => entry.email === email.email)) result.emails.push(email);
    }
  }
  let baseForLinks = parsed;
  try {
    baseForLinks = new URL(homepage.finalUrl);
  } catch {
    // keep original
  }
  const links = extractContactLinks(homepage.text, baseForLinks);
  for (const link of links) {
    if (result.emails.length >= 3 || result.pagesChecked >= 1 + MAX_CONTACT_PAGES) break;
    let linkUrl: URL;
    try {
      linkUrl = new URL(link);
    } catch {
      continue;
    }
    if (hostOf(linkUrl) !== baseHost) continue;
    if (!robotsAllows(rules, `${linkUrl.pathname}${linkUrl.search}`)) continue;
    try {
      const page = await fetchText(fetchImpl, linkUrl.href, options.timeoutMs ?? 8_000);
      result.pagesChecked += 1;
      if (!page.ok) continue;
      if (/html|text/i.test(page.contentType) || page.contentType === "") {
        for (const email of extractEmailsFromHtml(page.text, page.finalUrl)) {
          if (!result.emails.some((entry) => entry.email === email.email)) result.emails.push(email);
        }
      }
    } catch (error) {
      result.errors.push(`${link}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (crawlDelaySeconds > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, crawlDelaySeconds * 1000)));
    }
  }
  result.emails = result.emails.slice(0, 3);
  return result;
}

export interface EnrichmentSummary {
  processed: number;
  completed: number;
  failed: number;
  emailsStaged: number;
  remaining: number;
}

export async function enrichPendingBusinesses(options: {
  limit?: number;
  deadline?: number;
  fetchImpl?: typeof fetch;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}): Promise<EnrichmentSummary> {
  const mode = await getQualificationMode();
  const summary: EnrichmentSummary = { processed: 0, completed: 0, failed: 0, emailsStaged: 0, remaining: 0 };
  if (mode !== "any_legitimate") {
    // Legacy no-website campaigns do not research operational websites.
    return summary;
  }
  const limit = Math.max(1, Math.min(options.limit ?? 12, 50));
  const deadline = options.deadline ?? Date.now() + 60_000;
  const rows = await query<{ id: string; website: string; name: string }>(
    `SELECT id, website, name FROM businesses
     WHERE archived_at IS NULL
       AND website_status = 'has_website'
       AND enrichment_status = 'pending'
       AND website IS NOT NULL
     ORDER BY created_at ASC LIMIT ?`,
    [limit],
  );
  for (const business of rows) {
    if (Date.now() >= deadline - 500) break;
    const now = nowIso();
    summary.processed += 1;
    try {
      const discovered = await discoverBusinessContactEmails(business.website, { fetchImpl: options.fetchImpl });
      const statements: Statement[] = [];
      for (const found of discovered.emails) {
        statements.push({
          sql: `INSERT OR IGNORE INTO email_verification_queue
            (business_id, email, email_domain, source, source_url, priority, email_status, created_at, updated_at)
            VALUES (?, ?, ?, 'website', ?, 6, 'pending', ?, ?)`,
          args: [business.id, found.email, found.email.split("@")[1] ?? "", found.sourceUrl, now, now],
        });
      }
      const completed = discovered.errors.length === 0 || discovered.emails.length > 0;
      statements.push({
        sql: `UPDATE businesses
              SET enrichment_status = ?, enrichment_checked_at = ?, enrichment_error = ?,
                  site_pages_checked = ?, updated_at = ?
              WHERE id = ?`,
        args: [
          completed ? "completed" : "failed",
          now,
          discovered.errors.length > 0 ? discovered.errors.join("; ").slice(0, 500) : null,
          discovered.pagesChecked,
          now,
          business.id,
        ],
      });
      await batch(statements);
      summary.emailsStaged += discovered.emails.length;
      if (completed) summary.completed += 1;
      else summary.failed += 1;
      options.log?.("info", `Contact research for ${business.name}: checked ${discovered.pagesChecked} page(s)`, {
        businessId: business.id,
        emailsFound: discovered.emails.length,
        robotsBlocked: discovered.robotsBlocked,
        errors: discovered.errors.slice(0, 2),
      });
    } catch (error) {
      summary.failed += 1;
      await run(
        `UPDATE businesses SET enrichment_status = 'failed', enrichment_checked_at = ?, enrichment_error = ?, updated_at = ? WHERE id = ?`,
        [now, (error instanceof Error ? error.message : String(error)).slice(0, 500), now, business.id],
      );
      options.log?.("warn", `Contact research failed for ${business.name}`, {
        businessId: business.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const remainingRows = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM businesses
     WHERE archived_at IS NULL AND website_status = 'has_website'
       AND enrichment_status = 'pending' AND website IS NOT NULL`,
  );
  summary.remaining = Number(remainingRows[0]?.n ?? 0);
  return summary;
}
