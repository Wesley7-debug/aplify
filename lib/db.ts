import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Client, InStatement } from "@libsql/client/web";
import { createClient } from "@libsql/client/web";

/**
 * Aplify V3 data layer.
 *
 * Default store: local SQLite (Node's built-in `node:sqlite`).
 * Set TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN) for hosted libSQL.
 *
 * `leads` is the active leads database and contains ONLY businesses + emails
 * that passed website qualification and both verification stages. The
 * `businesses` and `email_verification_queue` tables are temporary staging:
 * they hold discovered candidates and unverified/rejected addresses only and
 * are purged as soon as work is resolved. Legacy V1 business datasets are
 * intentionally discarded, never imported.
 *
 * Every write that must be atomic is sent through `batch()` which runs in a
 * single transaction on both backends.
 */

export type DbValue = string | number | null;

export interface Statement {
  sql: string;
  args: DbValue[];
}

interface Adapter {
  kind: "local" | "remote";
  label: string;
  query<T>(sql: string, args?: DbValue[]): Promise<T[]>;
  run(sql: string, args?: DbValue[]): Promise<number>;
  batch(statements: Statement[]): Promise<void>;
  close(): Promise<void>;
}

const SCHEMA_VERSION = "5";

const BUSINESSES_TABLE = `CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  business_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'osm',
  source_record_id TEXT,
  source_license TEXT,
  source_url TEXT,
  name TEXT NOT NULL,
  category TEXT,
  trade_key TEXT,
  city TEXT,
  region TEXT,
  country TEXT,
  country_code TEXT,
  lat REAL,
  lon REAL,
  website TEXT,
  website_status TEXT NOT NULL DEFAULT 'unverified',
  website_evidence TEXT,
  website_checked_at TEXT,
  enrichment_status TEXT NOT NULL DEFAULT 'pending',
  enrichment_checked_at TEXT,
  enrichment_error TEXT,
  site_pages_checked INTEGER NOT NULL DEFAULT 0,
  discovery_job_id TEXT,
  discovered_at TEXT NOT NULL,
  qualified_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const TABLES: string[] = [
  BUSINESSES_TABLE,
  `CREATE UNIQUE INDEX IF NOT EXISTS businesses_business_key_uq ON businesses(business_key)`,
  `CREATE INDEX IF NOT EXISTS businesses_website_status_ix ON businesses(website_status, created_at)`,
  `CREATE INDEX IF NOT EXISTS businesses_location_ix ON businesses(country_code, city, trade_key)`,
  `CREATE INDEX IF NOT EXISTS businesses_discovery_ix ON businesses(discovery_job_id)`,

  `CREATE TABLE IF NOT EXISTS email_verification_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id TEXT NOT NULL,
    email TEXT NOT NULL,
    email_domain TEXT NOT NULL,
    source TEXT,
    source_url TEXT,
    stage1_status TEXT NOT NULL DEFAULT 'pending',
    stage1_result TEXT,
    stage1_at TEXT,
    stage2_status TEXT NOT NULL DEFAULT 'pending',
    stage2_result TEXT,
    stage2_at TEXT,
    final_status TEXT NOT NULL DEFAULT 'pending',
    email_status TEXT NOT NULL DEFAULT 'pending',
    verification_provider TEXT,
    verification_outcome TEXT,
    verified_at TEXT,
    rejection_reason TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    stage2_attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    locked_by TEXT,
    locked_until TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(email, business_id)
  )`,
  `CREATE INDEX IF NOT EXISTS evq_pending_ix ON email_verification_queue(final_status, next_attempt_at, id)`,
  `CREATE INDEX IF NOT EXISTS evq_business_ix ON email_verification_queue(business_id)`,
  `CREATE INDEX IF NOT EXISTS evq_email_ix ON email_verification_queue(email)`,

  `CREATE TABLE IF NOT EXISTS leads (
    id TEXT PRIMARY KEY,
    business_id TEXT NOT NULL,
    business_key TEXT NOT NULL,
    email TEXT NOT NULL,
    email_source TEXT,
    email_is_role INTEGER NOT NULL DEFAULT 0,
    email_domain TEXT,
    verification_method TEXT,
    confidence TEXT NOT NULL DEFAULT 'high',
    stage1_summary TEXT,
    stage2_summary TEXT,
    business_name TEXT NOT NULL DEFAULT '',
    category TEXT,
    trade_key TEXT,
    city TEXT,
    region TEXT,
    country TEXT,
    source TEXT,
    source_url TEXT,
    website TEXT,
    website_status TEXT NOT NULL DEFAULT 'no_website',
    website_evidence TEXT,
    email_status TEXT NOT NULL DEFAULT 'unknown',
    qualification_score INTEGER NOT NULL DEFAULT 0,
    assigned_campaign_id TEXT,
    outreach_status TEXT NOT NULL DEFAULT 'not_contacted',
    last_contacted_at TEXT,
    reply_status TEXT,
    reply_classification TEXT,
    reply_at TEXT,
    opted_out_at TEXT,
    bounced_at TEXT,
    verification_provider TEXT,
    verification_outcome TEXT,
    verified_at TEXT,
    verification_expires_at TEXT,
    research_notes TEXT,
    last_researched_at TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    qualified_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(business_id),
    UNIQUE(email)
  )`,
  `CREATE INDEX IF NOT EXISTS leads_status_ix ON leads(status, expires_at)`,
  `CREATE INDEX IF NOT EXISTS leads_business_key_ix ON leads(business_key)`,
  `CREATE INDEX IF NOT EXISTS leads_qualification_ix ON leads(status, email_status, qualification_score, qualified_at)`,
  `CREATE INDEX IF NOT EXISTS leads_campaign_ix ON leads(assigned_campaign_id, outreach_status)`,
  `CREATE INDEX IF NOT EXISTS leads_verification_expiry_ix ON leads(verification_expires_at, status)`,

  `CREATE TABLE IF NOT EXISTS outreach_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    business_key TEXT NOT NULL,
    business_name TEXT,
    business_id TEXT,
    campaign_id TEXT,
    message_id TEXT,
    gmail_message_id TEXT,
    gmail_thread_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    subject TEXT,
    error TEXT,
    reply_classification TEXT,
    reply_excerpt TEXT,
    sent_at TEXT,
    replied_at TEXT,
    bounced_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(email),
    UNIQUE(business_key)
  )`,
  `CREATE INDEX IF NOT EXISTS outreach_history_business_ix ON outreach_history(business_key)`,
  `CREATE INDEX IF NOT EXISTS outreach_history_message_ix ON outreach_history(message_id)`,
  `CREATE INDEX IF NOT EXISTS outreach_history_reply_ix ON outreach_history(status, reply_classification, replied_at)`,

  `CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    dedupe_key TEXT,
    data TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_uq ON notifications(dedupe_key) WHERE dedupe_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS notifications_created_ix ON notifications(created_at DESC, id DESC)`,

  `CREATE TABLE IF NOT EXISTS suppressions (
    email TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    business_key TEXT,
    source TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS email_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS campaigns (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    template_id TEXT,
    daily_limit INTEGER,
    qualification_mode TEXT NOT NULL DEFAULT 'no_website',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS outreach_messages (
    id TEXT PRIMARY KEY,
    campaign_id TEXT NOT NULL,
    lead_id TEXT,
    business_id TEXT,
    business_key TEXT NOT NULL,
    email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    scheduled_at TEXT NOT NULL,
    next_attempt_at TEXT,
    sent_at TEXT,
    gmail_message_id TEXT,
    gmail_thread_id TEXT,
    rfc_message_id TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(email),
    UNIQUE(business_key)
  )`,
  `CREATE INDEX IF NOT EXISTS outreach_messages_due_ix ON outreach_messages(status, scheduled_at, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS outreach_messages_campaign_ix ON outreach_messages(campaign_id, status)`,

  `CREATE TABLE IF NOT EXISTS gmail_accounts (
    id TEXT PRIMARY KEY,
    email TEXT,
    app_password_enc TEXT,
    smtp_host TEXT NOT NULL DEFAULT 'smtp.gmail.com',
    smtp_port INTEGER NOT NULL DEFAULT 465,
    smtp_security TEXT NOT NULL DEFAULT 'tls',
    status TEXT NOT NULL DEFAULT 'disconnected',
    last_error TEXT,
    last_checked_at TEXT,
    last_sync_at TEXT,
    connected_at TEXT,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS verification_rejections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    business_id TEXT,
    business_name TEXT,
    stage INTEGER,
    reason TEXT NOT NULL,
    detail TEXT,
    email_status TEXT,
    verification_provider TEXT,
    verification_outcome TEXT,
    checked_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS verification_rejections_created_ix ON verification_rejections(created_at, id)`,

  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    dedupe_key TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    priority INTEGER NOT NULL DEFAULT 5,
    payload TEXT,
    cursor TEXT,
    progress TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    last_error TEXT,
    run_after TEXT NOT NULL,
    lease_until TEXT,
    locked_by TEXT,
    parent_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe_uq ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS jobs_due_ix ON jobs(status, run_after, priority, created_at)`,

  `CREATE TABLE IF NOT EXISTS job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT,
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    data TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS job_events_job_ix ON job_events(job_id, id)`,

  `CREATE TABLE IF NOT EXISTS cron_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day TEXT NOT NULL,
    triggered_by TEXT,
    status TEXT NOT NULL,
    summary TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS ai_settings (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'gemini',
    model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
    api_key_enc TEXT,
    base_url TEXT,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS discovery_runs (
    id TEXT PRIMARY KEY,
    country TEXT NOT NULL,
    country_code TEXT NOT NULL,
    city TEXT,
    industry TEXT,
    target INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'auto',
    status TEXT NOT NULL DEFAULT 'pending',
    job_id TEXT,
    discovered INTEGER NOT NULL DEFAULT 0,
    new_businesses INTEGER NOT NULL DEFAULT 0,
    emails_staged INTEGER NOT NULL DEFAULT 0,
    queries INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0,
    cursor TEXT,
    last_error TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS discovery_runs_created_ix ON discovery_runs(created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS scheduler_cycles (
    cycle_key TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'running',
    triggered_by TEXT,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    summary TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS scheduler_cycles_started_ix ON scheduler_cycles(started_at DESC)`,
];

function nowIso(): string {
  return new Date().toISOString();
}

function localPath(url: string): string {
  const value = url.startsWith("file:") ? url.slice("file:".length) : url;
  if (value.startsWith("//")) return value.slice(2);
  return value;
}

function createAdapter(): Adapter {
  const url =
    (process.env.TURSO_DATABASE_URL ?? "").trim() ||
    (process.env.APLIFY_DB_URL ?? "").trim();
  const authToken = (process.env.TURSO_AUTH_TOKEN ?? "").trim();
  const target = url || "file:data/aplify.db";
  const remote = /^(libsql|https?|wss?):\/\//i.test(target);
  const needsToken = /^libsql:\/\//i.test(target);
  const useRemote = remote && (!needsToken || Boolean(authToken));
  if (remote && !useRemote) {
    console.warn(
      "[db] TURSO_AUTH_TOKEN is missing; using the local SQLite database instead. " +
        "Add a token to TURSO_AUTH_TOKEN to use Turso.",
    );
  }

  if (useRemote) {
    const client: Client = createClient({ url: target, authToken: authToken || undefined });
    let host = target;
    try {
      host = new URL(target).host;
    } catch {
      // keep the raw URL as a harmless label
    }

    return {
      kind: "remote",
      label: `turso:${host}`,
      async query<T>(sql: string, args: DbValue[] = []): Promise<T[]> {
        const result = await client.execute({ sql, args });
        return result.rows.map((row) => ({ ...row })) as T[];
      },
      async run(sql: string, args: DbValue[] = []): Promise<number> {
        const result = await client.execute({ sql, args });
        return Number(result.rowsAffected ?? 0);
      },
      async batch(statements: Statement[]): Promise<void> {
        if (statements.length === 0) return;
        const batch: InStatement[] = statements.map((statement) => ({
          sql: statement.sql,
          args: statement.args,
        }));
        await client.batch(batch, "write");
      },
      async close(): Promise<void> {
        client.close();
      },
    };
  }

  const path = localPath(target);
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA synchronous = NORMAL");

  return {
    kind: "local",
    label: `sqlite:${path}`,
    async query<T>(sql: string, args: DbValue[] = []): Promise<T[]> {
      return database.prepare(sql).all(...args) as T[];
    },
    async run(sql: string, args: DbValue[] = []): Promise<number> {
      const result = database.prepare(sql).run(...args);
      return Number(result.changes ?? 0);
    },
    async batch(statements: Statement[]): Promise<void> {
      if (statements.length === 0) return;
      database.exec("BEGIN IMMEDIATE");
      try {
        for (const statement of statements) {
          database.prepare(statement.sql).run(...statement.args);
        }
        database.exec("COMMIT");
      } catch (cause) {
        try {
          database.exec("ROLLBACK");
        } catch {
          // Ignore a rollback failure; the original error is more useful.
        }
        throw cause;
      }
    },
    async close(): Promise<void> {
      database.close();
    },
  };
}

let adapter: Adapter | null = null;
let schemaReady: Promise<void> | null = null;

function db(): Adapter {
  if (!adapter) adapter = createAdapter();
  return adapter;
}

async function tableExists(name: string): Promise<boolean> {
  const rows = await db().query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [name],
  );
  return rows.length > 0;
}

async function tableColumns(name: string): Promise<Set<string>> {
  const rows = await db().query<{ name: string }>(`PRAGMA table_info("${name}")`);
  return new Set(rows.map((row) => row.name));
}

/** Normalise a business identity used for duplicate-outreach prevention. */
export function normalizeBusinessKey(name: string, city: string | null, country: string | null): string {
  const clean = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  return [clean(name), clean(city ?? ""), clean(country ?? "")].filter(Boolean).join("|");
}

function cleanStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

async function addColumnIfMissing(table: string, column: string, definition: string): Promise<void> {
  if (!(await tableExists(table))) return;
  const columns = await tableColumns(table);
  if (!columns.has(column)) {
    await db().run(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
  }
}

async function createSchema(): Promise<void> {
  // Settings must exist before the migration can record any progress.
  await db().batch([
    {
      sql: `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      args: [],
    },
  ]);

  // Drop obsolete legacy tables. We deliberately do NOT import old V1/V2
  // business datasets: unverified legacy records must never become leads.
  const obsolete = [
    "crawl_jobs",
    "crawl_cursor",
    "email_verifications",
    "website_verifications",
    "verification_jobs",
    "seen_businesses",
    "daily_contacts",
    "search_events",
    "users",
    "sessions",
    "system_settings",
    "suppression_list",
    "oauth_states",
    "businesses_v1",
    "app_settings",
    "campaign_templates",
    "dns_cache",
    "industry_rotation",
    "outreach_events",
    "service_offers",
  ];
  for (const table of obsolete) {
    if (await tableExists(table)) await db().run(`DROP TABLE IF EXISTS "${table}"`);
  }

  if (await tableExists("businesses")) {
    const cols = await tableColumns("businesses");
    if (!cols.has("business_key")) await db().run("DROP TABLE IF EXISTS businesses");
  }
  if (await tableExists("email_verification_queue")) {
    const cols = await tableColumns("email_verification_queue");
    if (!cols.has("stage1_status") || !cols.has("stage2_attempts")) {
      await db().run("DROP TABLE IF EXISTS email_verification_queue");
    }
  }
  if (await tableExists("gmail_accounts")) {
    const cols = await tableColumns("gmail_accounts");
    if (!cols.has("app_password_enc")) await db().run("DROP TABLE IF EXISTS gmail_accounts");
  }
  if (await tableExists("campaigns")) {
    const cols = await tableColumns("campaigns");
    if (!cols.has("template_id")) await db().run("DROP TABLE IF EXISTS campaigns");
  }
  if (await tableExists("outreach_messages")) {
    const cols = await tableColumns("outreach_messages");
    if (!cols.has("business_key") || !cols.has("next_attempt_at")) {
      await db().run("DROP TABLE IF EXISTS outreach_messages");
    }
  }
  if (await tableExists("jobs")) {
    const cols = await tableColumns("jobs");
    if (!cols.has("run_after") || !cols.has("dedupe_key") || !cols.has("lease_until")) {
      await db().run("DROP TABLE IF EXISTS jobs");
    }
  }

  // Upgrade compatible V2 tables in place with additive columns.
  await addColumnIfMissing("leads", "business_name", "TEXT NOT NULL DEFAULT ''");
  await addColumnIfMissing("leads", "category", "TEXT");
  await addColumnIfMissing("leads", "trade_key", "TEXT");
  await addColumnIfMissing("leads", "city", "TEXT");
  await addColumnIfMissing("leads", "region", "TEXT");
  await addColumnIfMissing("leads", "country", "TEXT");
  await addColumnIfMissing("leads", "source", "TEXT");
  await addColumnIfMissing("leads", "source_url", "TEXT");
  await addColumnIfMissing("leads", "website", "TEXT");
  await addColumnIfMissing("leads", "website_status", "TEXT NOT NULL DEFAULT 'no_website'");
  await addColumnIfMissing("leads", "website_evidence", "TEXT");
  await addColumnIfMissing("outreach_history", "business_name", "TEXT");

  // Autonomous prospecting fields must exist before the V5 indexes in TABLES
  // are created on upgraded (existing) databases.
  await addColumnIfMissing("businesses", "enrichment_status", "TEXT NOT NULL DEFAULT 'pending'");
  await addColumnIfMissing("businesses", "enrichment_checked_at", "TEXT");
  await addColumnIfMissing("businesses", "enrichment_error", "TEXT");
  await addColumnIfMissing("businesses", "site_pages_checked", "INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing("email_verification_queue", "email_status", "TEXT NOT NULL DEFAULT 'pending'");
  await addColumnIfMissing("email_verification_queue", "verification_provider", "TEXT");
  await addColumnIfMissing("email_verification_queue", "verification_outcome", "TEXT");
  await addColumnIfMissing("email_verification_queue", "verified_at", "TEXT");
  await addColumnIfMissing("leads", "email_status", "TEXT NOT NULL DEFAULT 'unknown'");
  await addColumnIfMissing("leads", "qualification_score", "INTEGER NOT NULL DEFAULT 0");
  await addColumnIfMissing("leads", "assigned_campaign_id", "TEXT");
  await addColumnIfMissing("leads", "outreach_status", "TEXT NOT NULL DEFAULT 'not_contacted'");
  await addColumnIfMissing("leads", "last_contacted_at", "TEXT");
  await addColumnIfMissing("leads", "reply_status", "TEXT");
  await addColumnIfMissing("leads", "reply_classification", "TEXT");
  await addColumnIfMissing("leads", "reply_at", "TEXT");
  await addColumnIfMissing("leads", "opted_out_at", "TEXT");
  await addColumnIfMissing("leads", "bounced_at", "TEXT");
  await addColumnIfMissing("leads", "verification_provider", "TEXT");
  await addColumnIfMissing("leads", "verification_outcome", "TEXT");
  await addColumnIfMissing("leads", "verified_at", "TEXT");
  await addColumnIfMissing("leads", "verification_expires_at", "TEXT");
  await addColumnIfMissing("leads", "research_notes", "TEXT");
  await addColumnIfMissing("leads", "last_researched_at", "TEXT");
  await addColumnIfMissing("outreach_history", "reply_classification", "TEXT");
  await addColumnIfMissing("outreach_history", "reply_excerpt", "TEXT");

  await db().batch(TABLES.map((sql) => ({ sql, args: [] })));

  // AI campaign metadata (additive migration for existing V3 databases).
  await addColumnIfMissing("campaigns", "kind", "TEXT NOT NULL DEFAULT 'manual'");
  await addColumnIfMissing("campaigns", "target_country", "TEXT");
  await addColumnIfMissing("campaigns", "target_city", "TEXT");
  await addColumnIfMissing("campaigns", "target_industry", "TEXT");
  await addColumnIfMissing("campaigns", "generation_day", "TEXT");
  await addColumnIfMissing("campaigns", "generation_key", "TEXT");
  await addColumnIfMissing("campaigns", "ai_provider", "TEXT");
  await addColumnIfMissing("campaigns", "ai_model", "TEXT");
  await addColumnIfMissing("campaigns", "generation_source", "TEXT");
  await addColumnIfMissing("campaigns", "generation_warning", "TEXT");
  await addColumnIfMissing("campaigns", "approved_at", "TEXT");
  await addColumnIfMissing("campaigns", "approved_by", "TEXT");
  await addColumnIfMissing("campaigns", "qualification_mode", "TEXT NOT NULL DEFAULT 'no_website'");

  // Remaining additive migrations for tables created by TABLES above.
  await addColumnIfMissing("verification_rejections", "email_status", "TEXT");
  await addColumnIfMissing("verification_rejections", "verification_provider", "TEXT");
  await addColumnIfMissing("verification_rejections", "verification_outcome", "TEXT");
  await addColumnIfMissing("verification_rejections", "checked_at", "TEXT");
  // Backfill leads created before explicit email statuses existed: those were
  // dual-stage verified and are migrated as valid until their expiry.
  await db().run(
    `UPDATE leads SET
       email_status = CASE WHEN email_status = 'unknown' THEN 'valid' ELSE email_status END,
       verified_at = COALESCE(verified_at, qualified_at),
       verification_expires_at = COALESCE(verification_expires_at, expires_at),
       qualification_score = CASE WHEN qualification_score = 0 THEN 80 ELSE qualification_score END,
       verification_provider = COALESCE(verification_provider, 'builtin')
     WHERE verification_method = 'dns_mx+smtp_rcpt' AND email_status = 'unknown'`,
  );
  await db().batch([
    { sql: "CREATE UNIQUE INDEX IF NOT EXISTS campaigns_generation_key_uq ON campaigns(generation_key) WHERE generation_key IS NOT NULL", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS campaigns_kind_day_ix ON campaigns(kind, generation_day)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS businesses_enrichment_ix ON businesses(website_status, enrichment_status, created_at)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS leads_qualification_ix ON leads(status, email_status, qualification_score, qualified_at)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS leads_campaign_ix ON leads(assigned_campaign_id, outreach_status)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS leads_verification_expiry_ix ON leads(verification_expires_at, status)", args: [] },
    { sql: "CREATE INDEX IF NOT EXISTS outreach_history_reply_ix ON outreach_history(status, reply_classification, replied_at)", args: [] },
    { sql: "CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe_uq ON notifications(dedupe_key) WHERE dedupe_key IS NOT NULL", args: [] },
  ]);

  const now = nowIso();
  const defaults: Array<[string, string]> = [
    ["schema_version", SCHEMA_VERSION],
    ["automation_paused", "false"],
    ["daily_send_limit", "15"],
    ["max_daily_send_limit", "50"],
    ["hourly_send_limit", "5"],
    ["max_emails_per_prospect", "1"],
    ["send_ramp_enabled", "false"],
    ["ramp_current_limit", "15"],
    ["ramp_last_increase_date", ""],
    ["send_delay_ms", "2000"],
    ["verification_concurrency", "4"],
    ["discovery_max_records", "120"],
    ["discovery_query_budget", "4"],
    ["discovery_enabled", "true"],
    ["sending_enabled", "true"],
    ["campaign_daily_queue_target", "60"],
    ["verification_min_score", "0"],
    ["qualification_mode", "no_website"],
    ["qualification_min_score", "50"],
    ["verification_expiry_days", "30"],
    ["verification_provider", "builtin"],
    ["bounce_pause_threshold", "0.05"],
    ["bounce_min_sample", "20"],
    ["verification_smtp_enabled", "true"],
    ["verification_smtp_timeout_ms", "8000"],
    ["verification_max_attempts", "3"],
    ["verification_qualified_total", "0"],
    ["verification_rejected_total", "0"],
    ["discovery_rotation", JSON.stringify({ tradeIndex: 0, placeIndex: 0, tileIndex: 0 })],
    ["overture_offset", "0"],
    ["retention_days", "20"],
    ["sender_name", ""],
    ["ai_autopilot", "false"],
    ["ai_target_country", "Nigeria"],
    ["ai_target_city", ""],
    ["ai_target_industry", "Restaurants"],
    ["ai_notes", ""],
    ["ai_campaign_goal", "Start a genuine conversation and invite a short reply if the service is relevant."],
    [
      "ai_campaign_constraints",
      "No fabricated claims, no pressure, concise, accurate sender identity, and a clear opt-out.",
    ],
    ["discovery_discovered_total", "0"],
    ["prospect_target", "1000"],
    ["prospect_milestone_1000_reached_at", ""],
    ["automation_cycle_hours", "12"],
    ["automation_window_minutes", "150"],
    ["last_cycle_key", ""],
    ["last_cycle_started_at", ""],
    ["last_cycle_completed_at", ""],
    ["last_cycle_status", ""],
    ["consecutive_schedule_failures", "0"],
    ["last_schedule_failure_at", ""],
    ["last_schedule_success_at", ""],
    ["deliverability_guard_enabled", "true"],
    ["deliverability_last_check_at", ""],
    ["sender_spf_status", "unknown"],
    ["sender_dkim_status", "unknown"],
    ["sender_dmarc_status", "unknown"],
    ["sender_health_risk", "unknown"],
    ["sender_health_summary", ""],
    ["last_cron_at", ""],
    ["last_cron_day", ""],
    ["last_workflow_day", ""],
    ["discovery_regions", JSON.stringify(["Africa", "Europe", "North America", "South America", "Asia", "Oceania"])],
    ["discovery_country_codes", JSON.stringify(["NG", "US", "GB", "CA", "DE", "FR", "NL", "ES", "IT", "BR", "MX", "IN", "SG", "AU", "ZA", "KE", "GH", "AE"])],
    ["discovery_industries", JSON.stringify(["Restaurants", "Hotels", "Dentists", "Clinics", "Law firms", "Accountants", "Beauty salons", "Auto repair shops", "Gyms", "Travel agencies"])],
  ];
  const settingStatements: Statement[] = defaults.map(([key, value]) => ({
    sql: "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?,?,?)",
    args: [key, value, now],
  }));
  settingStatements.push({
    sql: "INSERT OR IGNORE INTO ai_settings (id, provider, model, api_key_enc, base_url, updated_at) VALUES ('default', 'gemini', 'gemini-2.5-flash', NULL, NULL, ?)",
    args: [now],
  });
  // Default configurable template and active campaign.
  settingStatements.push({
    sql: `INSERT OR IGNORE INTO email_templates (id, name, subject, body, active, created_at, updated_at)
          VALUES (?,?,?,?,1,?,?)`,
    args: [
      "default",
      "Website gap outreach",
      "Quick question about {{business_name}}'s website",
      [
        "Hi {{business_name}} team,",
        "",
        "I came across {{business_name}} in {{city}} while looking at {{category}} businesses in the area and noticed there isn't an official website listed for you.",
        "",
        "I help local businesses get a simple, fast website that makes it easy for customers to find your hours, location, and contact details. Would it be okay if I sent over a couple of examples?",
        "",
        "If you'd rather not hear from me, reply \"unsubscribe\" or use this link: {{unsubscribe_url}}",
        "",
        "Thanks,",
        "{{sender_name}}",
      ].join("\n"),
      now,
      now,
    ],
  });
  settingStatements.push({
    sql: `INSERT OR IGNORE INTO campaigns (id, name, description, status, template_id, daily_limit, created_at, updated_at)
          VALUES (?,?,?, 'active', 'default', NULL, ?, ?)`,
    args: ["default", "Website outreach", "Automated daily outreach to qualified no-website businesses", now, now],
  });
  await db().batch(settingStatements);

  // Always record the current schema version after a successful migration.
  await db().run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [SCHEMA_VERSION, now],
  );
}

async function initSchema(): Promise<void> {
  await createSchema();
}

/** Idempotent — safe to call on every request; the work happens once. */
export function ensureDb(): Promise<void> {
  if (!schemaReady) {
    schemaReady = initSchema().catch((cause) => {
      schemaReady = null;
      throw cause;
    });
  }
  return schemaReady;
}

export function dbTarget(): { kind: "local" | "remote"; label: string } {
  return { kind: db().kind, label: db().label };
}

export async function query<T>(sql: string, args: DbValue[] = []): Promise<T[]> {
  await ensureDb();
  return db().query<T>(sql, args);
}

export async function run(sql: string, args: DbValue[] = []): Promise<number> {
  await ensureDb();
  return db().run(sql, args);
}

export async function batch(statements: Statement[]): Promise<void> {
  await ensureDb();
  if (statements.length === 0) return;
  for (let index = 0; index < statements.length; index += 400) {
    await db().batch(statements.slice(index, index + 400));
  }
}

export async function closeDb(): Promise<void> {
  if (!adapter) return;
  await adapter.close();
  adapter = null;
  schemaReady = null;
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export { nowIso, cleanStr };

// ── Settings ────────────────────────────────────────────────────────────────

export async function getSetting(key: string, fallback = ""): Promise<string> {
  const rows = await query<{ value: string }>("SELECT value FROM settings WHERE key = ?", [key]);
  return rows[0]?.value ?? fallback;
}

export async function getNumberSetting(key: string, fallback: number): Promise<number> {
  const value = Number(await getSetting(key, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

export async function getBoolSetting(key: string, fallback = false): Promise<boolean> {
  const value = await getSetting(key, fallback ? "true" : "false");
  return value === "true" || value === "1";
}

export async function setSetting(key: string, value: string): Promise<void> {
  await run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, nowIso()],
  );
}

export async function getAllSettings(): Promise<Record<string, string>> {
  const rows = await query<{ key: string; value: string }>("SELECT key, value FROM settings");
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

/** Atomically add to a numeric setting counter (used for verification progress). */
export async function incrementSetting(key: string, delta = 1): Promise<void> {
  await run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CAST(CAST(COALESCE(NULLIF(settings.value, ''), '0') AS INTEGER) + ? AS INTEGER),
       updated_at = excluded.updated_at`,
    [key, String(Math.trunc(delta)), nowIso(), Math.trunc(delta)],
  );
}
