/**
 * Isolated regression suite for Aplify V3.
 *
 * Runs against a temporary local SQLite file. TURSO_DATABASE_URL and
 * TURSO_AUTH_TOKEN are cleared before any application module is imported so
 * the test run can never touch a remote database.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDir = mkdtempSync(join(tmpdir(), "aplify-tests-"));
const testDbPath = join(tempDir, "test.db");
const originalDbUrl = `file:${testDbPath}`;

process.env.APLIFY_DB_URL = originalDbUrl;
process.env.APLIFY_SECRETS_FILE = join(tempDir, "secrets.json");
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
process.env.ADMIN_PASSWORD = "test-admin-password";
process.env.ADMIN_SESSION_SECRET = "test-admin-session-secret";
process.env.UNSUBSCRIBE_SECRET = "test-unsubscribe-secret";
process.env.CRON_SECRET = "test-cron-secret";
process.env.TOKEN_ENCRYPTION_KEY = "a".repeat(64);
process.env.APP_BASE_URL = "https://aplify.test";
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;

const db = await import("@/lib/db");
const cryptoMod = await import("@/lib/crypto");
const auth = await import("@/lib/auth");
const unsubscribe = await import("@/lib/unsubscribe");
const validate = await import("@/lib/verification/validate");
const dns = await import("@/lib/verification/dns");
const stages = await import("@/lib/verification/stages");
const queueMod = await import("@/lib/verification/queue");
const ingest = await import("@/lib/ingest");
const qualify = await import("@/lib/qualify");
const campaigns = await import("@/lib/campaigns");
const cleanup = await import("@/lib/cleanup");
const suppressions = await import("@/lib/suppressions");
const automation = await import("@/lib/automation");
const worker = await import("@/lib/worker");
const workflow = await import("@/lib/workflow");
const admin = await import("@/lib/admin-actions");
const cronAuth = await import("@/lib/cron-auth");
const appSecrets = await import("@/lib/app-secrets");
const gmail = await import("@/lib/gmail");
const aiProvider = await import("@/lib/ai/provider");
const bulk = await import("@/lib/discovery/bulk");
const enrichment = await import("@/lib/discovery/enrichment");
const verificationProvider = await import("@/lib/verification/provider");
const reverify = await import("@/lib/verification/reverify");
const deliverability = await import("@/lib/deliverability");
const notifications = await import("@/lib/notifications");
const autonomy = await import("@/lib/autonomy");

type Test = { name: string; fn: () => Promise<void> | void };
const tests: Test[] = [];
function test(name: string, fn: () => Promise<void> | void): void {
  tests.push({ name, fn });
}

async function fresh(): Promise<void> {
  await db.closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(testDbPath + suffix);
    } catch {
      // already gone
    }
  }
  await db.ensureDb();
}

async function count(sql: string, args: import("@/lib/db").DbValue[] = []): Promise<number> {
  const rows = await db.query<{ n: number }>(sql, args);
  return Number(rows[0]?.n ?? 0);
}

async function setting(key: string): Promise<string> {
  return db.getSetting(key, "");
}

function setTestEnv(updates: Record<string, string | undefined>): () => void {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(updates)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function clearAiEnv(provider: string | undefined = undefined): () => void {
  return setTestEnv({
    AI_PROVIDER: provider,
    GEMINI_API_KEY: undefined,
    GOOGLE_API_KEY: undefined,
    AI_API_KEY: undefined,
    GEMINI_MODEL: undefined,
    AI_MODEL: undefined,
    GEMINI_API_BASE_URL: undefined,
    AI_API_BASE_URL: undefined,
    GOOGLE_GEMINI_BASE_URL: undefined,
  });
}

const ISO = () => new Date().toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function mxResolver(
  hosts: string[],
  options: { status?: number; nullMx?: boolean; a?: string[]; error?: boolean } = {},
): import("@/lib/verification/dns").DnsResolver {
  return {
    async resolve(name, type) {
      if (options.error) return null;
      const status = options.status ?? 0;
      if (type === "MX") {
        if (options.nullMx) {
          return { status, records: [{ type: 15, name, data: "0 ." }] };
        }
        return {
          status,
          records: hosts.map((host, index) => ({
            type: 15,
            name,
            data: `${10 + index * 10} ${host}.`,
          })),
        };
      }
      if (type === "A") {
        return {
          status,
          records: (options.a ?? []).map((ip) => ({ type: 1, name, data: ip })),
        };
      }
      return { status, records: [] };
    },
  };
}

function smtpResult(
  outcome: import("@/lib/verification/smtp").SmtpProbeOutcome,
  extra: Partial<import("@/lib/verification/smtp").SmtpProbeResult> = {},
): import("@/lib/verification/smtp").SmtpProbeResult {
  const rejected = outcome === "rejected" || outcome === "catch_all";
  return {
    outcome,
    host: "mx.acme.com",
    code: rejected ? 550 : outcome === "accepted" ? 250 : null,
    response: outcome,
    catchAllTested: outcome === "catch_all",
    catchAllAccepted: outcome === "catch_all",
    error: null,
    ...extra,
  };
}

function candidate(overrides: Partial<import("@/lib/ingest").DiscoveredCandidate> = {}): import("@/lib/ingest").DiscoveredCandidate {
  return {
    source: "osm",
    sourceRecordId: "node/1",
    sourceLicense: "ODbL",
    sourceUrl: "https://www.openstreetmap.org/node/1",
    name: "Acme Plumbing",
    category: "plumber",
    tradeKey: "plumber",
    city: "Lagos",
    region: "Lagos",
    country: "Nigeria",
    countryCode: "NG",
    lat: 6.45,
    lon: 3.39,
    address: "12 Main Street",
    phone: "+234-000-0000",
    ...overrides,
  };
}

async function insertLeadRow(options: {
  id: string;
  businessId: string;
  businessKey: string;
  businessName?: string;
  email: string;
  qualifiedAt?: string;
  expiresAt?: string;
  status?: string;
}): Promise<void> {
  const now = ISO();
  const qualifiedAt = options.qualifiedAt ?? now;
  const expiresAt = options.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString();
  await db.run(
    `INSERT INTO leads (id, business_id, business_key, email, email_source, email_is_role, email_domain,
       verification_method, confidence, stage1_summary, stage2_summary, business_name, category, trade_key,
       city, region, country, source, source_url, website, website_status, website_evidence,
       email_status, qualification_score, verification_provider, verified_at, verification_expires_at,
       outreach_status, status, qualified_at, expires_at, created_at, updated_at)
     VALUES (?,?,?,?,?,0,?,?,'high','{}','{}',?,'plumber','plumber','Lagos','Lagos','Nigeria','osm',
       'https://osm.test',NULL,'no_website','{"rule":"source_absent"}',
       'valid',80,'builtin',?,?,'not_contacted',?,?,?,?,?)`,
    [
      options.id,
      options.businessId,
      options.businessKey,
      options.email,
      "test",
      options.email.split("@")[1] ?? "",
      "dns_mx+smtp_rcpt",
      options.businessName ?? options.businessKey,
      qualifiedAt,
      expiresAt,
      options.status ?? "active",
      qualifiedAt,
      expiresAt,
      qualifiedAt,
      now,
    ],
  );
}

async function createEligibleLead(name: string, email: string): Promise<{ businessId: string; businessKey: string; leadId: string }> {
  await ingest.ingestCandidates([
    candidate({
      name,
      email,
      sourceRecordId: `node/${name}`,
      sourceUrl: `https://www.openstreetmap.org/node/${encodeURIComponent(name)}`,
      website: null,
    }),
  ]);
  const businessRows = await db.query<{ id: string; business_key: string }>(
    "SELECT id, business_key FROM businesses WHERE name = ? LIMIT 1",
    [name],
  );
  const business = businessRows[0];
  assert.ok(business, "business was ingested");
  const leadId = `lead_test_${name.replace(/\W+/g, "_")}`;
  await insertLeadRow({ id: leadId, businessId: business.id, businessKey: business.business_key, businessName: name, email });
  return { businessId: business.id, businessKey: business.business_key, leadId };
}

async function createTargetedLead(options: {
  name: string;
  email: string;
  city: string;
  country: string;
  tradeKey: string;
  category: string;
}): Promise<{ businessId: string; businessKey: string; leadId: string }> {
  const created = await createEligibleLead(options.name, options.email);
  await db.run(
    "UPDATE leads SET city = ?, country = ?, trade_key = ?, category = ? WHERE id = ?",
    [options.city, options.country, options.tradeKey, options.category, created.leadId],
  );
  await db.run(
    "UPDATE businesses SET city = ?, country = ?, trade_key = ?, category = ? WHERE id = ?",
    [options.city, options.country, options.tradeKey, options.category, created.businessId],
  );
  return created;
}

function jsonRequest(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers });
}

// ── Pure helpers ────────────────────────────────────────────────────────────

test("crypto: AES-256-GCM roundtrip, randomization, and tamper rejection", () => {
  const first = cryptoMod.encryptSecret("refresh-token-value");
  const second = cryptoMod.encryptSecret("refresh-token-value");
  assert.ok(first.startsWith("v1."));
  assert.notEqual(first, second);
  assert.ok(!first.includes("refresh-token-value"));
  assert.equal(cryptoMod.decryptSecret(first), "refresh-token-value");
  assert.equal(cryptoMod.decryptSecret(`${first.slice(0, -2)}xx`), null);
  assert.equal(cryptoMod.decryptSecret("not-an-encrypted-value"), null);
  assert.equal(cryptoMod.decryptSecret(null), null);

  const saved = process.env.TOKEN_ENCRYPTION_KEY;
  try {
    process.env.TOKEN_ENCRYPTION_KEY = "b".repeat(64);
    assert.equal(cryptoMod.decryptSecret(first), null);
  } finally {
    process.env.TOKEN_ENCRYPTION_KEY = saved;
  }
});

test("auth: admin session signing, tampering, and password comparison", async () => {
  assert.equal(auth.adminConfigured(), true);
  const token = await auth.createSessionToken();
  assert.ok(token);
  assert.equal(await auth.verifySessionToken(token), true);
  assert.equal(await auth.verifySessionToken(`${token}x`), false);
  assert.equal(await auth.verifySessionToken(undefined), false);
  assert.equal(await auth.verifySessionToken("1.bad"), false);
  assert.equal(auth.passwordMatches("test-admin-password"), true);
  assert.equal(auth.passwordMatches("wrong"), false);
  assert.equal(await auth.verifyAdminPassword("test-admin-password"), true);
  assert.equal(await auth.verifyAdminPassword("wrong"), false);
  assert.equal(await auth.hasAdminPasswordConfigured(), true);

  const saved = process.env.ADMIN_PASSWORD;
  try {
    delete process.env.ADMIN_PASSWORD;
    assert.equal(auth.adminConfigured(), false);
    assert.equal(auth.passwordMatches(""), false);
  } finally {
    process.env.ADMIN_PASSWORD = saved;
  }
});

test("admin setup: one-time scrypt password is stored hashed and cannot be overwritten", async () => {
  await fresh();
  const saved = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;
  try {
    assert.equal(await auth.hasAdminPasswordConfigured(), false);
    assert.equal(await auth.verifyAdminPassword("long-enough-pass"), false);
    await assert.rejects(() => auth.setInitialAdminPassword("short"), /at least 10/);
    await auth.setInitialAdminPassword("long-enough-pass");
    assert.equal(await auth.hasAdminPasswordConfigured(), true);
    assert.equal(await auth.verifyAdminPassword("long-enough-pass"), true);
    assert.equal(await auth.verifyAdminPassword("wrong-password"), false);
    const hash = await setting("admin_password_hash");
    assert.ok(hash.startsWith("scrypt$"));
    assert.ok(!hash.includes("long-enough-pass"));
    await assert.rejects(() => auth.setInitialAdminPassword("another-password"), /already configured/i);
  } finally {
    process.env.ADMIN_PASSWORD = saved;
  }
});

test("unsubscribe: signed tokens verify, tampering fails, URLs are stable", () => {
  const token = unsubscribe.createUnsubscribeToken("Owner@Acme.COM", "acme|lagos|nigeria");
  const verified = unsubscribe.verifyUnsubscribeToken(token);
  assert.deepEqual(verified, { email: "owner@acme.com", businessKey: "acme|lagos|nigeria" });
  assert.equal(unsubscribe.verifyUnsubscribeToken(`${token}x`), null);
  assert.equal(unsubscribe.verifyUnsubscribeToken(""), null);
  assert.equal(unsubscribe.verifyUnsubscribeToken("garbage"), null);
  const url = unsubscribe.unsubscribeUrl("owner@acme.com", "acme|lagos|nigeria");
  assert.ok(url.startsWith("https://aplify.test/api/unsubscribe?token="));
  const saved = process.env.UNSUBSCRIBE_SECRET;
  try {
    process.env.UNSUBSCRIBE_SECRET = "different-secret";
    assert.equal(unsubscribe.verifyUnsubscribeToken(token), null);
  } finally {
    process.env.UNSUBSCRIBE_SECRET = saved;
  }
});

test("cron auth: uses CRON_SECRET or an auto-generated local secret and accepts header forms", () => {
  const saved = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    const generated = appSecrets.getAppSecret("CRON_SECRET");
    assert.ok(generated.length >= 64, "missing secret was generated");
    assert.equal(
      cronAuth.authorizeCron(jsonRequest("http://localhost/api/cron/daily", { authorization: `Bearer ${generated}` })).ok,
      true,
    );
    assert.equal(cronAuth.authorizeCron(jsonRequest("http://localhost/api/cron/daily")).ok, false);

    process.env.CRON_SECRET = "secret-123";
    const missing = cronAuth.authorizeCron(jsonRequest("http://localhost/api/cron/daily"));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 401);

    const wrong = cronAuth.authorizeCron(
      jsonRequest("http://localhost/api/cron/daily", { authorization: "Bearer nope" }),
    );
    assert.equal(wrong.ok, false);

    assert.equal(
      cronAuth.authorizeCron(jsonRequest("http://localhost/api/cron/daily", { authorization: "Bearer secret-123" })).ok,
      true,
    );
    assert.equal(
      cronAuth.authorizeCron(jsonRequest("http://localhost/api/cron/daily", { "x-cron-secret": "secret-123" })).ok,
      true,
    );
  } finally {
    if (saved === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = saved;
  }
});

test("email validation: normalizes addresses and rejects malformed/junk/disposable addresses", () => {
  assert.equal(validate.normalizeEmailAddress(" MailTo:John.Doe+tag@Example.COM?subject=hi "), "john.doe+tag@example.com");
  const valid = validate.validateEmailSyntax("  MailTo:Owner@Acme.com  ");
  assert.equal(valid.valid, true);
  assert.equal(valid.normalized, "owner@acme.com");
  for (const bad of ["", "no-at", "a@b", "a..b@acme.com", ".a@acme.com", "a@-acme.com", "a@acme..com", "a b@acme.com", `${"a".repeat(65)}@acme.com`]) {
    assert.equal(validate.validateEmailSyntax(bad).valid, false, `expected invalid: ${bad}`);
  }
  assert.equal(validate.checkEmailJunk("owner@acme.com").junk, false);
  assert.equal(validate.checkEmailJunk("owner@mailinator.com").disposable, true);
  assert.equal(validate.checkEmailJunk("owner@example.com").junk, true);
  assert.equal(validate.checkEmailJunk("noreply@acme.com").junk, true);
  assert.equal(validate.checkEmailJunk("abcdef0123456789@acme.com").junk, true);
  assert.equal(validate.checkEmailJunk("info@acme.com").isRole, true);
  assert.equal(validate.checkEmailJunk("sales@acme.com").isRole, true);
  assert.equal(validate.isDisposableDomain("sub.mailinator.com"), true);
  assert.equal(validate.isPlaceholderDomain("foo.test.com"), true);
});

test("DNS helpers: MX priority sorting, null MX detection, A/AAAA extraction, error propagation", async () => {
  const resolver: import("@/lib/verification/dns").DnsResolver = {
    async resolve(name, type) {
      if (type === "MX") {
        return {
          status: 0,
          records: [
            { type: 15, name, data: "20 mx2.acme.com." },
            { type: 15, name, data: "10 mx1.acme.com." },
            { type: 1, name, data: "1.2.3.4" },
          ],
        };
      }
      if (type === "A") return { status: 0, records: [{ type: 1, name, data: "1.2.3.4" }] };
      return { status: 0, records: [{ type: 28, name, data: "2001:db8::1" }] };
    },
  };
  const result = await dns.lookupDomainDns("Acme.com", resolver);
  assert.deepEqual(result.mx, [
    { host: "mx1.acme.com", priority: 10 },
    { host: "mx2.acme.com", priority: 20 },
  ]);
  assert.equal(result.nullMx, false);
  assert.deepEqual(result.a, ["1.2.3.4"]);
  assert.deepEqual(result.aaaa, ["2001:db8::1"]);
  assert.equal(result.error, null);

  const nullMx = await dns.lookupDomainDns("acme.com", mxResolver([], { nullMx: true }));
  assert.equal(nullMx.nullMx, true);
  const unavailable = await dns.lookupDomainDns("acme.com", mxResolver([], { error: true }));
  assert.equal(unavailable.error, "DNS lookup unavailable");
});

test("verification stages: independent DNS/MX + SMTP signals and uncertain outcomes", async () => {
  let dnsCalls = 0;
  const countingResolver: import("@/lib/verification/dns").DnsResolver = {
    async resolve(name, type) {
      dnsCalls += 1;
      return mxResolver(["mx.acme.com"]).resolve(name, type);
    },
  };

  const pass1 = await stages.stage1Verify("Owner@Acme.com", { resolver: countingResolver });
  assert.equal(pass1.passed, true);
  assert.equal(pass1.checks.isRole, false);
  assert.equal((pass1.checks.dns as { mx: Array<{ host: string }> }).mx[0]?.host, "mx.acme.com");

  const callsBeforeStage2 = dnsCalls;
  let sawCatchAllTest = false;
  const pass2 = await stages.stage2Verify("owner@acme.com", {
    resolver: countingResolver,
    smtpProbe: async (options) => {
      sawCatchAllTest = options.testCatchAll === true;
      assert.deepEqual(options.mxHosts, ["mx.acme.com"]);
      return smtpResult("accepted");
    },
  });
  assert.equal(pass2.passed, true);
  assert.equal(pass2.checks.mailbox, "smtp_accepted");
  assert.equal(sawCatchAllTest, true);
  assert.ok(dnsCalls > callsBeforeStage2, "Stage 2 performs its own DNS lookup");

  const nx = await stages.stage1Verify("owner@acme.com", { resolver: mxResolver([], { status: 3 }) });
  assert.equal(nx.passed, false);
  assert.equal(nx.retryable, false);
  const noMx = await stages.stage1Verify("owner@acme.com", { resolver: mxResolver([]) });
  assert.equal(noMx.passed, false);
  assert.equal(noMx.retryable, false);
  const nullMx = await stages.stage1Verify("owner@acme.com", { resolver: mxResolver([], { nullMx: true }) });
  assert.equal(nullMx.passed, false);
  const dnsDown = await stages.stage1Verify("owner@acme.com", { resolver: mxResolver([], { error: true }) });
  assert.equal(dnsDown.passed, false);
  assert.equal(dnsDown.retryable, true);
  const disposable = await stages.stage1Verify("owner@mailinator.com", { resolver: mxResolver(["mx.mailinator.com"]) });
  assert.equal(disposable.passed, false);
  assert.equal(disposable.retryable, false);

  const stage2Base = {
    resolver: mxResolver(["mx.acme.com"]),
  };
  const accepted = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpProbe: async () => smtpResult("accepted") });
  assert.equal(accepted.passed, true);
  const catchAll = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpProbe: async () => smtpResult("catch_all") });
  assert.equal(catchAll.passed, false);
  assert.equal(catchAll.retryable, false);
  assert.equal(catchAll.checks.mailbox, "catch_all");
  const rejected = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpProbe: async () => smtpResult("rejected") });
  assert.equal(rejected.passed, false);
  assert.equal(rejected.retryable, false);
  const temp = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpProbe: async () => smtpResult("temp_failure") });
  assert.equal(temp.passed, false);
  assert.equal(temp.retryable, true);
  const unknown = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpProbe: async () => smtpResult("unknown") });
  assert.equal(unknown.passed, false);
  assert.equal(unknown.retryable, false);
  const blocked = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpProbe: async () => smtpResult("blocked") });
  assert.equal(blocked.passed, false);
  assert.equal(blocked.retryable, false);
  const networkTimeout = await stages.stage2Verify("owner@acme.com", {
    ...stage2Base,
    smtpProbe: async () => ({ ...smtpResult("unknown"), error: "SMTP timeout" }),
  });
  assert.equal(networkTimeout.passed, false);
  assert.equal(networkTimeout.retryable, true);
  assert.equal(networkTimeout.checks.infrastructure, true);
  const disabled = await stages.stage2Verify("owner@acme.com", { ...stage2Base, smtpEnabled: false });
  assert.equal(disabled.passed, false);
  assert.equal(disabled.retryable, false);
  const stage2DnsDown = await stages.stage2Verify("owner@acme.com", {
    resolver: mxResolver([], { error: true }),
    smtpProbe: async () => smtpResult("accepted"),
  });
  assert.equal(stage2DnsDown.passed, false);
  assert.equal(stage2DnsDown.retryable, true);
});

// ── Database-backed pipeline ────────────────────────────────────────────────

test("schema/migration: initializes V3 schema defaults and deterministic business identity", async () => {
  await fresh();
  assert.equal(await setting("schema_version"), "5");
  assert.equal(await setting("qualification_mode"), "no_website");
  assert.equal(await setting("prospect_target"), "1000");
  assert.equal(await setting("automation_cycle_hours"), "12");
  assert.equal(await setting("discovery_enabled"), "true");
  assert.equal(await setting("sending_enabled"), "true");
  assert.equal(await count("SELECT COUNT(*) AS n FROM notifications"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM scheduler_cycles"), 0);
  const leadCols = await db.query<{ name: string }>("PRAGMA table_info(leads)");
  assert.ok(leadCols.some((col) => col.name === "email_status"));
  assert.ok(leadCols.some((col) => col.name === "qualification_score"));
  assert.ok(leadCols.some((col) => col.name === "outreach_status"));
  assert.ok(leadCols.some((col) => col.name === "verification_expires_at"));
  assert.equal(await setting("ai_autopilot"), "false");
  assert.equal(await setting("ai_target_country"), "Nigeria");
  assert.equal(await setting("ai_notes"), "");
  assert.equal(await count("SELECT COUNT(*) AS n FROM ai_settings WHERE id = 'default'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM discovery_runs"), 0);
  assert.equal(await setting("daily_send_limit"), "15");
  assert.equal(await setting("retention_days"), "20");
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_templates WHERE id = 'default'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM campaigns WHERE id = 'default'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'oauth_states'"), 0);
  const gmailCols = await db.query<{ name: string }>("PRAGMA table_info(gmail_accounts)");
  assert.ok(gmailCols.some((col) => col.name === "app_password_enc"));
  assert.ok(!gmailCols.some((col) => col.name === "refresh_token_enc"));
  const businessCols = await db.query<{ name: string }>("PRAGMA table_info(businesses)");
  assert.ok(!businessCols.some((col) => col.name === "phone"));
  assert.ok(!businessCols.some((col) => col.name === "address"));
  assert.equal(ingest.businessIdForKey("acme|lagos|nigeria").startsWith("biz_"), true);
  assert.equal(ingest.businessIdForKey("acme|lagos|nigeria").length, 28);
});

test("ingest: stores source evidence, stages emails only, never downgrades website status", async () => {
  await fresh();
  const summary = await ingest.ingestCandidates([
    candidate({ name: "No Site Co", email: "Owner@NoSite.com", website: null }),
    candidate({ name: "Has Site Co", email: "owner@hassite.com", website: "www.hassite.com" }),
    candidate({ name: "Bad Email Co", email: "not-an-email", website: null }),
    candidate({ name: "No Site Co", email: "owner@nosite.com", website: null }),
  ]);
  assert.equal(summary.businesses, 3);
  assert.equal(summary.newBusinesses, 3);
  assert.equal(summary.emailsStaged, 2);
  assert.equal(summary.noWebsite, 2);
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue WHERE final_status = 'pending'"), 2);

  const noSite = await db.query<{ website_status: string; email: string }>(
    "SELECT website_status, website_evidence AS email FROM businesses WHERE name = 'No Site Co'",
  );
  assert.equal(noSite[0]?.website_status, "no_website");
  const queue = await db.query<{ email: string; priority: number }>(
    "SELECT email, priority FROM email_verification_queue ORDER BY email",
  );
  assert.deepEqual(queue.map((row) => row.email), ["owner@hassite.com", "owner@nosite.com"]);
  const hasSite = await db.query<{ website: string; website_status: string }>(
    "SELECT website, website_status FROM businesses WHERE name = 'Has Site Co'",
  );
  assert.equal(hasSite[0]?.website, "https://www.hassite.com");
  assert.equal(hasSite[0]?.website_status, "unverified");

  // A later source record without a website must not clear the known website.
  await ingest.ingestCandidates([candidate({ name: "Has Site Co", email: "owner@hassite.com", website: null })]);
  const after = await db.query<{ website: string; website_status: string }>(
    "SELECT website, website_status FROM businesses WHERE name = 'Has Site Co'",
  );
  assert.equal(after[0]?.website, "https://www.hassite.com");
  assert.equal(after[0]?.website_status, "unverified");

  // A later record with a website upgrades a no-website business back to unverified.
  await ingest.ingestCandidates([candidate({ name: "No Site Co", website: "https://nosites.com" })]);
  const upgraded = await db.query<{ website_status: string; website: string | null }>(
    "SELECT website_status, website FROM businesses WHERE name = 'No Site Co'",
  );
  assert.equal(upgraded[0]?.website_status, "unverified");
  assert.equal(upgraded[0]?.website, "https://nosites.com");
});

test("website classification: reachable sites disqualify, social/parked/unreachable/absent qualify", async () => {
  const okFetch: typeof fetch = async () =>
    new Response("<html><body>Welcome to our real business</body></html>", { status: 200 });
  const reachable = await qualify.classifyWebsite("https://real.example?x=1" /* placeholder host only used via injected fetch */, { fetchImpl: okFetch });
  // example domains are rejected as placeholder email domains, not website hosts; classification is generic.
  assert.equal(reachable.status, "has_website");
  assert.equal(reachable.evidence.rule, "website_responds");

  const social = await qualify.classifyWebsite("https://www.facebook.com/acme", { fetchImpl: okFetch });
  assert.equal(social.status, "no_website");
  assert.equal(social.evidence.rule, "social_profile_only");

  const parkedFetch: typeof fetch = async () => new Response("This domain is for sale. Buy this domain", { status: 200 });
  const parked = await qualify.classifyWebsite("https://parked.test", { fetchImpl: parkedFetch });
  assert.equal(parked.status, "no_website");
  assert.equal(parked.evidence.rule, "parked_domain");

  const status404: typeof fetch = async () => new Response("missing", { status: 404 });
  const unreachable = await qualify.classifyWebsite("https://missing.test", { fetchImpl: status404 });
  assert.equal(unreachable.status, "no_website");
  assert.equal(unreachable.evidence.rule, "website_unreachable");

  const throwingFetch: typeof fetch = async () => {
    throw new Error("connection refused");
  };
  const thrown = await qualify.classifyWebsite("https://down.test", { fetchImpl: throwingFetch });
  assert.equal(thrown.status, "no_website");
  assert.equal(thrown.evidence.rule, "website_unreachable");

  const absent = await qualify.classifyWebsite(null);
  assert.equal(absent.status, "no_website");
  assert.equal(absent.evidence.rule, "source_absent");

  const nonHttp = await qualify.classifyWebsite("mailto:owner@acme.com");
  assert.equal(nonHttp.status, "no_website");
  assert.equal(nonHttp.evidence.rule, "non_http_website_url");

  const malformed = await qualify.classifyWebsite("not a valid website");
  assert.equal(malformed.status, "no_website");
  assert.equal(malformed.evidence.rule, "invalid_website_url");
});

test("verification queue: only dual-stage passes become qualified leads with self-contained snapshots", async () => {
  await fresh();
  await ingest.ingestCandidates([candidate({ name: "Acme Plumbing", email: "info@acme.com", website: null })]);
  const deps: import("@/lib/verification/stages").VerificationDeps = {
    resolver: mxResolver(["mx.acme.com"]),
    smtpProbe: async () => smtpResult("accepted"),
  };
  const summary = await queueMod.processVerificationQueue({
    workerId: "test",
    concurrency: 2,
    deps,
  });
  assert.equal(summary.processed, 1);
  assert.equal(summary.qualified, 1);
  assert.equal(summary.remaining, 0);

  const leads = await db.query<{
    email: string;
    confidence: string;
    verification_method: string;
    email_is_role: number;
    email_domain: string;
    business_name: string;
    website_status: string;
    category: string;
  }>("SELECT email, confidence, verification_method, email_is_role, email_domain, business_name, website_status, category FROM leads");
  assert.equal(leads.length, 1);
  assert.equal(leads[0]?.email, "info@acme.com");
  assert.equal(leads[0]?.confidence, "high");
  assert.equal(leads[0]?.verification_method, "dns_mx+smtp_rcpt");
  assert.equal(leads[0]?.email_is_role, 1);
  assert.equal(leads[0]?.email_domain, "acme.com");
  assert.equal(leads[0]?.business_name, "Acme Plumbing");
  assert.equal(leads[0]?.website_status, "no_website");
  assert.equal(leads[0]?.category, "plumber");

  // Qualified addresses leave the staging queue, and the staging business is
  // purged because the lead now carries its own snapshot.
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses"), 0);
  assert.equal(await setting("verification_qualified_total"), "1");
  assert.equal(await setting("verification_rejected_total"), "0");
});

test("verification queue: rejects catch-all/unknown/temp exhaustion, respects retries and duplicates", async () => {
  await fresh();
  await ingest.ingestCandidates([
    candidate({ name: "Catch All Co", email: "owner@catchall.com", website: null }),
    candidate({ name: "Temp Co", email: "owner@temp.com", website: null }),
    candidate({ name: "Unknown Co", email: "owner@unknown.com", website: null }),
  ]);
  const tempDeps: import("@/lib/verification/stages").VerificationDeps = {
    resolver: mxResolver(["mx.acme.com"]),
    smtpProbe: async (options) =>
      options.email.includes("catchall")
        ? smtpResult("catch_all")
        : options.email.includes("unknown")
          ? smtpResult("unknown")
          : smtpResult("temp_failure", { code: 451 }),
  };
  const first = await queueMod.processVerificationQueue({ workerId: "test", concurrency: 3, deps: tempDeps });
  assert.equal(first.processed, 3);
  assert.equal(first.rejected, 2);
  assert.equal(first.retried, 1);
  assert.equal(first.qualified, 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads"), 0);

  // Rejected addresses are purged from queue + staging businesses. Only
  // minimal rejection summaries (without the email address) remain.
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue WHERE email IN ('owner@catchall.com', 'owner@unknown.com')"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE name IN ('Catch All Co', 'Unknown Co')"), 0);
  const rejectedReasons = await db.query<{ business_name: string; stage: number; reason: string; detail: string | null }>(
    "SELECT business_name, stage, reason, detail FROM verification_rejections ORDER BY business_name",
  );
  assert.equal(rejectedReasons.length, 2);
  assert.ok(rejectedReasons.some((row) => row.business_name === "Catch All Co" && row.reason.includes("Catch-all")));
  assert.ok(rejectedReasons.some((row) => row.business_name === "Unknown Co" && row.reason.includes("unknown")));
  const rejectionCols = await db.query<{ name: string }>("PRAGMA table_info(verification_rejections)");
  assert.ok(!rejectionCols.some((col) => col.name === "email"));
  assert.equal(await setting("verification_rejected_total"), "2");

  const pending = await db.query<{ stage1_status: string; stage2_status: string; stage2_attempts: number; final_status: string; next_attempt_at: string | null }>(
    "SELECT stage1_status, stage2_status, stage2_attempts, final_status, next_attempt_at FROM email_verification_queue WHERE email = 'owner@temp.com'",
  );
  assert.equal(pending[0]?.stage1_status, "passed");
  assert.equal(pending[0]?.stage2_status, "pending");
  assert.equal(pending[0]?.stage2_attempts, 1);
  assert.equal(pending[0]?.final_status, "pending");
  assert.ok(pending[0]?.next_attempt_at && Date.parse(pending[0].next_attempt_at) > Date.now());

  // Move the retry time into the past and supply a passing SMTP probe.
  await db.run("UPDATE email_verification_queue SET next_attempt_at = ? WHERE email = 'owner@temp.com'", [daysAgo(1)]);
  const passDeps: import("@/lib/verification/stages").VerificationDeps = {
    resolver: mxResolver(["mx.acme.com"]),
    smtpProbe: async () => smtpResult("accepted"),
  };
  const second = await queueMod.processVerificationQueue({ workerId: "test", deps: passDeps });
  assert.equal(second.qualified, 1);
  const lead = await db.query<{ email: string; business_name: string }>("SELECT email, business_name FROM leads");
  assert.equal(lead[0]?.email, "owner@temp.com");
  assert.equal(lead[0]?.business_name, "Temp Co");
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue WHERE email = 'owner@temp.com'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE name = 'Temp Co'"), 0);

  // Duplicate email across another business is rejected after qualification.
  await ingest.ingestCandidates([candidate({ name: "Temp Duplicate Co", email: "owner@temp.com", website: null })]);
  const duplicate = await queueMod.processVerificationQueue({ workerId: "test", deps: passDeps });
  assert.equal(duplicate.qualified, 0);
  assert.equal(duplicate.rejected, 1);
  const duplicateRow = await db.query<{ reason: string }>(
    "SELECT reason FROM verification_rejections WHERE business_name = 'Temp Duplicate Co'",
  );
  assert.equal(duplicateRow[0]?.reason, "duplicate_lead");
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE name = 'Temp Duplicate Co'"), 0);
});

test("verification queue: DNS retry/exhaustion, website gate, suppression, and contacted rejection", async () => {
  await fresh();
  await ingest.ingestCandidates([
    candidate({ name: "Dns Down Co", email: "owner@dnsdown.com", website: null }),
    candidate({ name: "Website Co", email: "owner@website.com", website: "https://website.test" }),
    candidate({ name: "Suppressed Co", email: "owner@suppressed.com", website: null }),
    candidate({ name: "Contacted Co", email: "owner@contacted.com", website: null }),
  ]);

  // Website-bearing businesses wait until website qualification decides.
  const waiting = await queueMod.processVerificationQueue({
    workerId: "test",
    deps: { resolver: mxResolver([], { error: true }) },
  });
  // Website row is skipped, DNS rows retry.
  const websiteRow = await db.query<{ final_status: string; next_attempt_at: string | null }>(
    "SELECT final_status, next_attempt_at FROM email_verification_queue WHERE email = 'owner@website.com'",
  );
  assert.equal(websiteRow[0]?.final_status, "pending");
  assert.ok(websiteRow[0]?.next_attempt_at);
  assert.ok(waiting.skipped >= 1);

  // Mark website business as having an official website.
  await db.run("UPDATE businesses SET website_status = 'has_website' WHERE name = 'Website Co'");
  await db.run("UPDATE email_verification_queue SET next_attempt_at = NULL WHERE email = 'owner@website.com'");

  // Suppress and pre-contact two others.
  await suppressions.suppressEmail({ email: "owner@suppressed.com", reason: "manual", source: "test" });
  const contacted = await db.query<{ business_key: string }>(
    "SELECT business_key FROM businesses WHERE name = 'Contacted Co'",
  );
  const contactedKey = contacted[0]?.business_key ?? "";
  await db.run(
    `INSERT INTO outreach_history (email, business_key, status, created_at, updated_at)
     VALUES (?, ?, 'sent', ?, ?)`,
    ["owner@contacted.com", contactedKey, ISO(), ISO()],
  );

  const passingDeps: import("@/lib/verification/stages").VerificationDeps = {
    resolver: mxResolver(["mx.acme.com"]),
    smtpProbe: async () => smtpResult("accepted"),
  };
  await db.run(
    "UPDATE email_verification_queue SET next_attempt_at = NULL WHERE email IN ('owner@suppressed.com', 'owner@contacted.com')",
  );
  const summary = await queueMod.processVerificationQueue({
    workerId: "test",
    concurrency: 4,
    deps: passingDeps,
  });
  assert.equal(summary.qualified, 0);
  assert.ok(summary.rejected >= 3);

  const rejectionByBusiness = Object.fromEntries(
    (
      await db.query<{ business_name: string; reason: string }>(
        "SELECT business_name, reason FROM verification_rejections",
      )
    ).map((row) => [row.business_name, row.reason]),
  );
  assert.equal(rejectionByBusiness["Website Co"], "business_has_official_website");
  assert.equal(rejectionByBusiness["Suppressed Co"], "email_is_suppressed");
  assert.equal(rejectionByBusiness["Contacted Co"], "already_contacted_or_suppressed");
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue WHERE email IN ('owner@website.com', 'owner@suppressed.com', 'owner@contacted.com')"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE name IN ('Website Co', 'Suppressed Co', 'Contacted Co')"), 0);

  // DNS failures retry with backoff until verification_max_attempts is exhausted.
  const pendingDns = await db.query<{ final_status: string; attempts: number; next_attempt_at: string | null }>(
    "SELECT final_status, attempts, next_attempt_at FROM email_verification_queue WHERE email = 'owner@dnsdown.com'",
  );
  assert.equal(pendingDns[0]?.final_status, "pending");
  assert.ok(pendingDns[0]?.next_attempt_at);
  const errorDeps: import("@/lib/verification/stages").VerificationDeps = {
    resolver: mxResolver([], { error: true }),
  };
  await db.run("UPDATE email_verification_queue SET next_attempt_at = ? WHERE email = 'owner@dnsdown.com'", [daysAgo(1)]);
  const retry2 = await queueMod.processVerificationQueue({ workerId: "test", deps: errorDeps });
  assert.equal(retry2.retried, 1);
  await db.run("UPDATE email_verification_queue SET next_attempt_at = ? WHERE email = 'owner@dnsdown.com'", [daysAgo(1)]);
  const retry3 = await queueMod.processVerificationQueue({ workerId: "test", deps: errorDeps });
  assert.equal(retry3.rejected, 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue WHERE email = 'owner@dnsdown.com'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE name = 'Dns Down Co'"), 0);
  const dnsRejection = await db.query<{ reason: string }>(
    "SELECT reason FROM verification_rejections WHERE business_name = 'Dns Down Co' ORDER BY id DESC LIMIT 1",
  );
  assert.ok(dnsRejection[0]?.reason.includes("DNS"));
});

test("campaigns: generation renders templates, deduplicates, and respects suppression/contacted state", async () => {
  await fresh();
  const lead1 = await createEligibleLead("Campaign One Co", "owner@campaignone.com");
  const lead2 = await createEligibleLead("Campaign Two Co", "owner@campaigntwo.com");
  const lead3 = await createEligibleLead("Campaign Three Co", "owner@campaignthree.com");

  assert.equal(campaigns.renderTemplate("Hi {{ business_name }} {{unknown}}", { business_name: "Acme" }), "Hi Acme ");

  await suppressions.suppressEmail({ email: "owner@campaigntwo.com", reason: "manual", source: "test" });
  await db.run(
    `INSERT INTO outreach_history (email, business_key, status, created_at, updated_at)
     VALUES (?, ?, 'sent', ?, ?)`,
    ["owner@campaignthree.com", lead3.businessKey, ISO(), ISO()],
  );

  const first = await campaigns.generateCampaignMessages({ limit: 10 });
  assert.equal(first.generated, 1);
  assert.equal(first.campaigns, 1);
  const messages = await db.query<{ email: string; subject: string; body: string; status: string; campaign_id: string }>(
    "SELECT email, subject, body, status, campaign_id FROM outreach_messages",
  );
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.email, "owner@campaignone.com");
  assert.equal(messages[0]?.status, "queued");
  assert.equal(messages[0]?.campaign_id, "default");
  assert.ok(messages[0]?.body.includes("Campaign One Co"));
  assert.ok(messages[0]?.body.includes("https://aplify.test/api/unsubscribe?token="));
  assert.ok(messages[0]?.subject.includes("Campaign One Co"));

  const history = await db.query<{ email: string; business_key: string; status: string }>(
    "SELECT email, business_key, status FROM outreach_history WHERE email = 'owner@campaignone.com'",
  );
  assert.equal(history[0]?.business_key, lead1.businessKey);
  assert.equal(history[0]?.status, "queued");

  // Repeated generation does not duplicate recipients or businesses.
  const second = await campaigns.generateCampaignMessages({ limit: 10 });
  assert.equal(second.generated, 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages"), 1);

  // Inactive campaigns are not generated.
  await db.run("UPDATE campaigns SET status = 'paused' WHERE id = 'default'");
  const paused = await campaigns.generateCampaignMessages({ limit: 10 });
  assert.equal(paused.generated, 0);
  assert.ok(lead2.leadId);
});

test("allowance and safety: sent history counts toward daily limit and bounce rate auto-pauses", async () => {
  await fresh();
  const today = automation.startOfUtcDay();
  for (let index = 0; index < 5; index += 1) {
    const status = index === 0 ? "unsubscribed" : index === 1 ? "bounced" : "sent";
    await db.run(
      `INSERT INTO outreach_history (email, business_key, status, sent_at, bounced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        `user${index}@example.org`,
        `biz${index}`,
        status,
        today,
        status === "bounced" ? today : null,
        ISO(),
        ISO(),
      ],
    );
  }
  await db.run(
    `INSERT INTO outreach_history (email, business_key, status, sent_at, created_at, updated_at)
     VALUES ('queued@example.org', 'bizq', 'queued', NULL, ?, ?)`,
    [ISO(), ISO()],
  );
  const allowance = await automation.getDailySendAllowance();
  assert.equal(allowance.sentToday, 5);
  assert.equal(allowance.effectiveLimit, 15);
  assert.equal(allowance.remainingToday, 10);

  await db.setSetting("send_ramp_enabled", "true");
  await db.setSetting("ramp_current_limit", "3");
  const ramped = await automation.getDailySendAllowance();
  assert.equal(ramped.effectiveLimit, 3);
  assert.equal(ramped.remainingToday, 0);

  await db.setSetting("send_ramp_enabled", "false");
  await db.setSetting("bounce_min_sample", "5");
  await db.setSetting("bounce_pause_threshold", "0.05");
  const safety = await automation.applySendingSafety();
  assert.equal(safety.paused, true);
  assert.equal(await automation.isAutomationPaused(), true);
  assert.equal(await setting("safety_hold_source"), "bounce_monitor");

  const sendPaused = await campaigns.sendDueMessages({ deadline: Date.now() + 1_000 });
  assert.equal(sendPaused.paused, true);
  assert.equal(sendPaused.sent, 0);

  await automation.resumeAutomation("test");
  assert.equal(await automation.isAutomationPaused(), false);
  const sendNotConnected = await campaigns.sendDueMessages({ deadline: Date.now() + 1_000 });
  assert.equal(sendNotConnected.paused, false);
  assert.equal(sendNotConnected.reason, "Gmail is not connected.");
  assert.equal(sendNotConnected.sent, 0);

  // Healthy history stays within threshold.
  await fresh();
  for (let index = 0; index < 20; index += 1) {
    await db.run(
      `INSERT INTO outreach_history (email, business_key, status, sent_at, bounced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        `ok${index}@example.org`,
        `okbiz${index}`,
        index === 0 ? "bounced" : "sent",
        today,
        index === 0 ? today : null,
        ISO(),
        ISO(),
      ],
    );
  }
  const healthy = await automation.applySendingSafety();
  assert.equal(healthy.paused, false);
  assert.equal(await automation.isAutomationPaused(), false);
});

test("suppressions/unsubscribe: opt-out is permanent, updates history, skips queue and deletes leads", async () => {
  await fresh();
  await createEligibleLead("Unsub Co", "owner@unsub.com");
  await campaigns.generateCampaignMessages({ limit: 5 });
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE status = 'queued'"), 1);

  // Also stage a pending verification row for the same address.
  await ingest.ingestCandidates([candidate({ name: "Unsub Other Co", email: "owner@unsub.com", website: null })]);

  const result = await suppressions.applyUnsubscribe("Owner@Unsub.com", "unsub|co|nigeria");
  assert.equal(result.email, "owner@unsub.com");
  assert.equal(result.reason, "unsubscribe");
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE status = 'skipped'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_history WHERE email = 'owner@unsub.com' AND status = 'unsubscribed'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue WHERE email = 'owner@unsub.com'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE name = 'Unsub Other Co'"), 0);
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM verification_rejections WHERE business_name = 'Unsub Other Co' AND reason = 'unsubscribed'"),
    1,
  );
  assert.equal(await suppressions.isEmailSuppressed(" OWNER@UNSUB.COM "), true);

  // A softer reason never downgrades an unsubscribe.
  await suppressions.suppressEmail({ email: "owner@unsub.com", reason: "manual", source: "test" });
  const stored = await db.query<{ reason: string }>("SELECT reason FROM suppressions WHERE email = 'owner@unsub.com'");
  assert.equal(stored[0]?.reason, "unsubscribe");

  // Manual suppression removes active leads and queued messages too.
  await createEligibleLead("Manual Suppress Co", "owner@manual.com");
  await campaigns.generateCampaignMessages({ limit: 5 });
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE email = 'owner@manual.com' AND status = 'queued'"), 1);
  await suppressions.suppressEmail({ email: "owner@manual.com", reason: "manual", source: "test" });
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads WHERE email = 'owner@manual.com'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE email = 'owner@manual.com' AND status = 'skipped'"), 1);
});

test("cleanup: retention removes temporary data, old staging businesses, and keeps opt-out/outreach records", async () => {
  await fresh();
  const now = new Date();
  const nowText = now.toISOString();
  const old = new Date(now.getTime() - 40 * 86_400_000).toISOString();
  const veryOld = new Date(now.getTime() - 120 * 86_400_000).toISOString();

  async function insertBusiness(id: string, key: string, discoveredAt: string) {
    await db.run(
      `INSERT INTO businesses (id, business_key, source, source_url, name, website_status,
         discovered_at, created_at, updated_at)
       VALUES (?, ?, 'osm', 'https://osm.test', ?, 'no_website', ?, ?, ?)`,
      [id, key, `Business ${id}`, discoveredAt, discoveredAt, discoveredAt],
    );
  }
  await insertBusiness("biz_old_lead", "old lead|lagos|nigeria", old);
  await insertBusiness("biz_old_active", "old active|lagos|nigeria", old);
  await insertBusiness("biz_recent", "recent|lagos|nigeria", nowText);

  await insertLeadRow({
    id: "lead_old_expired",
    businessId: "biz_old_lead",
    businessKey: "old lead|lagos|nigeria",
    businessName: "Business biz_old_lead",
    email: "oldlead@example.org",
    qualifiedAt: old,
    expiresAt: old,
  });
  await insertLeadRow({
    id: "lead_old_business_active",
    businessId: "biz_old_active",
    businessKey: "old active|lagos|nigeria",
    businessName: "Business biz_old_active",
    email: "oldactive@example.org",
    qualifiedAt: nowText,
    expiresAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
  });
  await insertLeadRow({
    id: "lead_recent",
    businessId: "biz_recent",
    businessKey: "recent|lagos|nigeria",
    businessName: "Business biz_recent",
    email: "recent@example.org",
    qualifiedAt: nowText,
    expiresAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
  });

  await db.run(
    `INSERT INTO email_verification_queue (business_id, email, email_domain, final_status, created_at, updated_at)
     VALUES ('biz_old_lead', 'oldqueue@example.org', 'example.org', 'pending', ?, ?),
            ('biz_recent', 'newqueue@example.org', 'example.org', 'pending', ?, ?)`,
    [old, old, nowText, nowText],
  );
  await db.run(
    `INSERT INTO outreach_messages (id, campaign_id, email, business_key, subject, body, status, scheduled_at, rfc_message_id, created_at, updated_at)
     VALUES ('msg_old', 'default', 'old@example.org', 'old biz', 's', 'b', 'sent', ?, 'rfc-old', ?, ?),
            ('msg_new', 'default', 'new@example.org', 'new biz', 's', 'b', 'queued', ?, 'rfc-new', ?, ?)`,
    [old, old, old, nowText, nowText, nowText],
  );
  await db.run(
    `INSERT INTO suppressions (email, reason, source, created_at, updated_at)
     VALUES ('kept@example.org', 'unsubscribe', 'test', ?, ?)`,
    [old, old],
  );
  await db.run(
    `INSERT INTO outreach_history (email, business_key, status, sent_at, created_at, updated_at)
     VALUES ('kept@example.org', 'kept biz', 'unsubscribed', ?, ?, ?)`,
    [old, old, old],
  );
  await db.run(
    `INSERT INTO jobs (id, type, status, run_after, created_at, updated_at, finished_at)
     VALUES ('job_old_done', 'cleanup', 'completed', ?, ?, ?, ?),
            ('job_recent_done', 'cleanup', 'completed', ?, ?, ?, ?)`,
    [old, old, old, old, nowText, nowText, nowText],
  );
  await db.run(
    "INSERT INTO job_events (job_id, level, message, created_at) VALUES ('job_old_done', 'info', 'old event', ?)",
    [old],
  );
  await db.run(
    "INSERT INTO cron_runs (day, triggered_by, status, started_at) VALUES ('2020-01-01', 'test', 'ok', ?)",
    [new Date(now.getTime() - 100 * 86_400_000).toISOString()],
  );
  await db.run(
    `INSERT INTO verification_rejections (business_id, business_name, stage, reason, detail, created_at)
     VALUES ('biz_old', 'Old Rejected Co', 2, 'catch_all', 'old', ?),
            ('biz_new', 'New Rejected Co', 2, 'unknown', 'new', ?)`,
    [veryOld, nowText],
  );

  const summary = await cleanup.runCleanup({ now, retentionDays: 20 });
  assert.equal(summary.retentionDays, 20);
  assert.equal(summary.leadsDeleted, 1);
  assert.equal(summary.queueDeleted, 1);
  assert.equal(summary.messagesDeleted, 1);
  assert.equal(summary.businessesDeleted, 2);
  assert.equal(summary.rejectionsDeleted, 1);
  assert.equal(summary.oldJobsDeleted, 1);
  assert.equal(summary.cronRunsDeleted, 1);
  assert.equal(summary.jobEventsDeleted, 1);

  assert.equal(await count("SELECT COUNT(*) AS n FROM leads WHERE id = 'lead_old_expired'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads WHERE id = 'lead_recent'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM leads WHERE id = 'lead_old_business_active'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE id = 'msg_old'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE id = 'msg_new'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM suppressions WHERE email = 'kept@example.org'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_history WHERE email = 'kept@example.org'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM cron_runs"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'job_old_done'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE id = 'job_old_done' OR id = 'job_recent_done'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE id IN ('biz_old_lead', 'biz_old_active')"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM businesses WHERE id = 'biz_recent'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM verification_rejections WHERE business_name = 'Old Rejected Co'"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM verification_rejections WHERE business_name = 'New Rejected Co'"), 1);

  const snapshot = await cleanup.retentionSnapshot();
  assert.equal(snapshot.suppressions, 1);
  assert.equal(snapshot.outreachHistory, 1);
  assert.equal(snapshot.leads, 2);
  assert.equal(snapshot.queue, 1);
});

test("jobs/worker: dedupe is immutable, unknown jobs fail permanently, leases recover, workflow enqueues once", async () => {
  await fresh();
  const first = await worker.enqueueJob({ type: "unknown_type", dedupeKey: "dup-1" });
  assert.equal(first.created, true);
  const second = await worker.enqueueJob({ type: "unknown_type", dedupeKey: "dup-1" });
  assert.equal(second.created, false);
  assert.equal(second.job.id, first.job.id);
  await db.run("UPDATE jobs SET status = 'completed', finished_at = ? WHERE id = ?", [ISO(), first.job.id]);
  const third = await worker.enqueueJob({ type: "unknown_type", dedupeKey: "dup-1" });
  assert.equal(third.created, false);
  assert.equal(third.job.status, "completed");

  // New dedupe key executes and fails permanently for an unknown handler.
  await fresh();
  const bad = await worker.enqueueJob({ type: "unknown_type", dedupeKey: "bad-1" });
  const failed = await worker.processDueJobs({ workerId: "test-worker", maxJobs: 1, timeBudgetMs: 5_000, jobTimeBudgetMs: 2_000 });
  assert.equal(failed.failed, 1);
  const badAfter = await worker.getJob(bad.job.id);
  assert.equal(badAfter?.status, "failed");
  assert.ok(badAfter?.last_error?.includes("Unknown job type"));
  const retried = await worker.resetJobForRetry(bad.job.id);
  assert.equal(retried?.status, "pending");
  assert.equal(retried?.attempts, 0);
  assert.equal(await worker.resetJobForRetry("does-not-exist"), null);

  // Expired running lease is reclaimed and processed.
  await fresh();
  await db.run(
    `INSERT INTO jobs (id, type, status, priority, attempts, max_attempts, run_after, lease_until, locked_by,
       created_at, updated_at, started_at)
     VALUES ('job_expired_lease', 'unknown_type', 'running', 5, 1, 3, ?, ?, 'dead-worker', ?, ?, ?)`,
    [daysAgo(1), daysAgo(1), daysAgo(1), daysAgo(1), daysAgo(1)],
  );
  const recovered = await worker.processDueJobs({ workerId: "test-worker", maxJobs: 1, timeBudgetMs: 5_000, jobTimeBudgetMs: 2_000 });
  assert.equal(recovered.failed, 1);
  const recoveredJob = await worker.getJob("job_expired_lease");
  assert.equal(recoveredJob?.status, "failed");
  assert.equal(recoveredJob?.attempts, 2);

  // Daily workflow: idempotent enqueue, child fan-out, no restart after completion.
  await fresh();
  const workflowFirst = await workflow.ensureDailyWorkflow("2026-01-02", "test");
  const workflowSecond = await workflow.ensureDailyWorkflow("2026-01-02", "test");
  assert.equal(workflowFirst.created, true);
  assert.equal(workflowSecond.created, false);
  assert.equal(workflowSecond.job.id, workflowFirst.job.id);
  assert.equal(workflowFirst.job.priority, 1);

  const run = await worker.processDueJobs({ workerId: "test-worker", maxJobs: 1, timeBudgetMs: 5_000, jobTimeBudgetMs: 2_000 });
  assert.equal(run.completed, 1);
  const workflowDone = await worker.getJob(workflowFirst.job.id);
  assert.equal(workflowDone?.status, "completed");

  const children = await db.query<{ type: string; status: string; parent_id: string; priority: number }>(
    "SELECT type, status, parent_id, priority FROM jobs WHERE parent_id = ? ORDER BY priority",
    [workflowFirst.job.id],
  );
  assert.deepEqual(
    children.map((child) => child.type),
    ["discovery", "website_qualification", "verification", "gmail_sync", "campaign_generation", "gmail_send", "cleanup"],
  );
  assert.ok(children.every((child) => child.status === "pending"));

  const again = await workflow.ensureDailyWorkflow("2026-01-02", "test");
  assert.equal(again.created, false);
  assert.equal(again.job.status, "completed");
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE type = 'daily_workflow'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE parent_id = ?", [workflowFirst.job.id]), 7);

  const reused = await worker.enqueueDailyChild({ type: "cleanup", day: "2026-01-02", priority: 8 });
  assert.equal(reused.created, false);
  assert.equal(reused.job.type, "cleanup");

  // Paused campaign generation job exits without generating.
  await fresh();
  await createEligibleLead("Paused Campaign Co", "owner@pausedcampaign.com");
  await automation.pauseAutomation("test hold", "test");
  const pausedJob = await worker.enqueueJob({ type: "campaign_generation" });
  const pausedRun = await worker.processDueJobs({ workerId: "test-worker", maxJobs: 1, timeBudgetMs: 5_000, jobTimeBudgetMs: 2_000 });
  assert.equal(pausedRun.completed, 1);
  const pausedDone = await worker.getJob(pausedJob.job.id);
  assert.equal(pausedDone?.status, "completed");
  assert.equal(pausedDone?.progress?.includes('"paused":true'), true);
  assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_messages"), 0);
});

test("admin actions: validates settings, templates, campaigns, suppressions and job controls", async () => {
  await fresh();
  const paused = await admin.runAdminAction("pause", { reason: "Owner pause" });
  assert.equal((paused.result.automation as { paused: boolean }).paused, true);
  assert.equal(await automation.isAutomationPaused(), true);
  const resumed = await admin.runAdminAction("resume", {});
  assert.equal((resumed.result.automation as { paused: boolean }).paused, false);

  await assert.rejects(
    () => admin.runAdminAction("save_settings", { settings: { daily_send_limit: 51 } }),
    admin.ActionError,
  );
  await assert.rejects(
    () => admin.runAdminAction("save_settings", { settings: { daily_send_limit: 30, max_daily_send_limit: 20 } }),
    admin.ActionError,
  );
  await assert.rejects(
    () => admin.runAdminAction("save_settings", { settings: { bounce_pause_threshold: 0.9 } }),
    admin.ActionError,
  );
  await admin.runAdminAction("save_settings", {
    settings: {
      daily_send_limit: 12,
      max_daily_send_limit: 25,
      ramp_current_limit: 40,
      send_ramp_enabled: true,
      bounce_pause_threshold: 0.08,
      sender_name: "  Owner  ",
      retention_days: 30,
    },
  });
  assert.equal(await setting("daily_send_limit"), "12");
  assert.equal(await setting("ramp_current_limit"), "12", "ramp clamped to daily limit");
  assert.equal(await setting("send_ramp_enabled"), "true");
  assert.equal(await setting("sender_name"), "Owner");
  assert.equal(await setting("retention_days"), "30");

  await assert.rejects(
    () => admin.runAdminAction("save_template", { template: { name: "", subject: "s", bodyText: "b" } }),
    admin.ActionError,
  );
  const createdTemplate = await admin.runAdminAction("save_template", {
    template: { name: "Follow up", subject: "Hello {{business_name}}", bodyText: "Body {{unsubscribe_url}}" },
  });
  const templateId = (createdTemplate.result.template as { id: string }).id;
  assert.ok(templateId.startsWith("tpl_"));
  await admin.runAdminAction("save_template", {
    template: { templateId, name: "Follow up v2", subject: "Hi", bodyText: "Body" },
  });
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_templates WHERE id = ? AND name = 'Follow up v2'", [templateId]), 1);

  await admin.runAdminAction("toggle_template", { templateId });
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_templates WHERE id = ? AND active = 0", [templateId]), 1);
  await admin.runAdminAction("toggle_template", { templateId });
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_templates WHERE id = ? AND active = 1", [templateId]), 1);

  // Cannot delete a template referenced by a campaign.
  await assert.rejects(() => admin.runAdminAction("delete_template", { templateId: "default" }), admin.ActionError);
  await assert.rejects(
    () => admin.runAdminAction("save_campaign", { name: "Bad", templateId: "missing", status: "active" }),
    admin.ActionError,
  );
  await assert.rejects(
    () => admin.runAdminAction("save_campaign", { name: "Bad", templateId, status: "active", dailyLimit: 51 }),
    admin.ActionError,
  );
  const createdCampaign = await admin.runAdminAction("save_campaign", {
    name: "Follow up campaign",
    description: "Second touch",
    templateId,
    status: "active",
    dailyLimit: 8,
  });
  const campaignId = (createdCampaign.result.campaign as { id: string }).id;
  assert.ok(campaignId.startsWith("camp_"));
  await assert.rejects(() => admin.runAdminAction("delete_template", { templateId }), admin.ActionError);
  await admin.runAdminAction("save_campaign", {
    campaignId,
    name: "Follow up campaign",
    templateId: "default",
    status: "paused",
  });
  const updatedCampaign = await db.query<{ status: string; template_id: string }>(
    "SELECT status, template_id FROM campaigns WHERE id = ?",
    [campaignId],
  );
  assert.equal(updatedCampaign[0]?.status, "paused");
  assert.equal(updatedCampaign[0]?.template_id, "default");
  await admin.runAdminAction("set_campaign_status", { campaignId, status: "active" });
  await assert.rejects(
    () => admin.runAdminAction("set_campaign_status", { campaignId: "missing", status: "active" }),
    admin.ActionError,
  );
  await admin.runAdminAction("delete_template", { templateId });
  assert.equal(await count("SELECT COUNT(*) AS n FROM email_templates WHERE id = ?", [templateId]), 0);

  // Cannot deactivate the last active template.
  await fresh();
  await assert.rejects(() => admin.runAdminAction("toggle_template", { templateId: "default" }), admin.ActionError);

  await assert.rejects(
    () => admin.runAdminAction("add_suppression", { email: "user@acme.com", reason: "hard_bounce" }),
    admin.ActionError,
  );
  await assert.rejects(
    () => admin.runAdminAction("add_suppression", { email: "not-an-email" }),
    admin.ActionError,
  );
  await admin.runAdminAction("add_suppression", {
    email: "User@Acme.com",
    reason: "unsubscribe",
    businessKey: "acme|lagos|nigeria",
    note: "Asked to stop",
  });
  await admin.runAdminAction("add_suppression", { email: "user@acme.com", reason: "manual" });
  const suppression = await db.query<{ reason: string; source: string }>(
    "SELECT reason, source FROM suppressions WHERE email = 'user@acme.com'",
  );
  assert.equal(suppression[0]?.reason, "unsubscribe");
  assert.equal(suppression[0]?.source, "admin");

  await assert.rejects(() => admin.runAdminAction("trigger_job", { type: "not-a-job" }), admin.ActionError);
  const triggered = await admin.runAdminAction("trigger_job", { type: "cleanup" });
  assert.equal((triggered.result as { created: boolean }).created, true);
  const triggeredAgain = await admin.runAdminAction("trigger_job", { type: "cleanup" });
  assert.equal((triggeredAgain.result as { deduped: boolean }).deduped, true);
  assert.equal(
    (triggeredAgain.result as { job: { id: string } }).job.id,
    (triggered.result as { job: { id: string } }).job.id,
  );
  await assert.rejects(
    () => admin.runAdminAction("retry_job", { jobId: (triggered.result as { job: { id: string } }).job.id }),
    admin.ActionError,
  );
  await assert.rejects(() => admin.runAdminAction("unknown_action", {}), admin.ActionError);

  const gmailTest = await admin.runAdminAction("test_gmail", {});
  assert.equal((gmailTest.result.gmailTest as { ok: boolean }).ok, false);
  const invalidTest = await admin.runAdminAction("test_gmail", { email: "owner@gmail.com", appPassword: "short" });
  assert.equal((invalidTest.result.gmailTest as { ok: boolean }).ok, false);
  await assert.rejects(
    () => admin.runAdminAction("save_gmail_credentials", { email: "owner@gmail.com", appPassword: "short" }),
    admin.ActionError,
  );
  await assert.rejects(() => admin.runAdminAction("send_test_email", {}), admin.ActionError);
  const disconnected = await admin.runAdminAction("disconnect_gmail", {});
  assert.equal(disconnected.result.disconnected, true);
  assert.equal((disconnected.result.gmail as { configured: boolean }).configured, false);
});

test("gmail helpers: SMTP App Password validation, MIME headers, encrypted storage, disconnected sync, error mapping", async () => {
  await fresh();
  const mime = gmail.buildMimeMessage({
    fromEmail: "owner@sender.com",
    fromName: "Owner\r\nInjected",
    to: "lead@acme.com",
    subject: "Hello ✓",
    text: "Line one\nLine two",
    rfcMessageId: "abc123@aplify.outreach",
    unsubscribeUrl: "https://aplify.test/api/unsubscribe?token=xyz",
  });
  assert.ok(mime.includes("Message-ID: <abc123@aplify.outreach>"));
  assert.ok(mime.includes("Subject: =?UTF-8?B?"));
  assert.ok(mime.includes("List-Unsubscribe: <https://aplify.test/api/unsubscribe?token=xyz>"));
  assert.ok(mime.includes("List-Unsubscribe-Post: List-Unsubscribe=One-Click"));
  assert.ok(!mime.includes("Owner\r\n"));
  assert.ok(!mime.includes("\r\nInjected"));

  assert.deepEqual(gmail.parseSmtpPort("587"), { port: 587, security: "starttls" });
  assert.deepEqual(gmail.parseSmtpPort(undefined), { port: 465, security: "tls" });
  assert.throws(() => gmail.parseSmtpPort(25), gmail.GmailError);
  assert.equal(gmail.normalizeGmailEmail(" Owner@Gmail.com "), "owner@gmail.com");
  assert.equal(gmail.normalizeAppPassword("abcd efgh ijkl mnop"), "abcdefghijklmnop");
  assert.throws(() => gmail.normalizeAppPassword("too-short"), gmail.GmailError);
  assert.throws(() => gmail.normalizeAppPassword("abcd-efgh-ijkl-mnop"), gmail.GmailError);
  assert.equal(gmail.classifySmtpError(Object.assign(new Error("Invalid login"), { code: "EAUTH" })).kind, "auth");
  assert.equal(
    gmail.classifySmtpError(Object.assign(new Error("Daily user sending limit reached"), { responseCode: 550 })).kind,
    "rate_limit",
  );
  assert.equal(
    gmail.classifySmtpError(Object.assign(new Error("550 5.1.1 User unknown"), { responseCode: 550 })).kind,
    "recipient",
  );
  assert.equal(gmail.classifySmtpError(Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" })).kind, "temporary");

  await db.run(
    `INSERT INTO gmail_accounts (id, email, app_password_enc, smtp_host, smtp_port, smtp_security, status, connected_at, updated_at)
     VALUES ('default', 'owner@gmail.com', ?, 'smtp.gmail.com', 465, 'tls', 'connected', ?, ?)`,
    [cryptoMod.encryptSecret("abcdefghijklmnop"), ISO(), ISO()],
  );
  const account = await gmail.getGmailAccount();
  assert.ok(account?.app_password_enc?.startsWith("v1."));
  assert.equal(cryptoMod.decryptSecret(account?.app_password_enc), "abcdefghijklmnop");
  const publicStatus = await gmail.getGmailPublicStatus();
  assert.equal(publicStatus.configured, true);
  assert.equal(publicStatus.host, "smtp.gmail.com");
  assert.equal(publicStatus.account?.email, "owner@gmail.com");
  assert.equal(publicStatus.account?.status, "connected");
  assert.equal(publicStatus.account?.smtpPort, 465);
  assert.equal("app_password_enc" in (publicStatus.account ?? {}), false);
  assert.ok(!JSON.stringify(publicStatus).includes("abcdefghijklmnop"));

  await gmail.disconnectGmail();
  const disconnected = await gmail.getGmailAccount();
  assert.equal(disconnected?.status, "disconnected");
  assert.equal(disconnected?.app_password_enc, null);
  assert.equal(disconnected?.email, null);
  const sync = await gmail.syncGmailActivity();
  assert.equal(sync.skipped, true);
  assert.equal(sync.reason, "Gmail not connected");
  assert.equal((await gmail.getGmailPublicStatus()).configured, false);
  assert.equal(gmail.looksLikeOptOut("Please unsubscribe me from these emails."), true);
  assert.equal(gmail.looksLikeOptOut("Could you remove me from your list?"), true);
  assert.equal(gmail.looksLikeOptOut("Please stop contacting me."), true);
  assert.equal(gmail.looksLikeOptOut("Thanks, I am interested in a website."), false);

  const dashboard = await workflow.getDashboardData();
  assert.equal(dashboard.database.kind, "local");
  assert.equal(dashboard.settings.daily_send_limit, "15");
  assert.equal(dashboard.templates.length, 1);
  assert.equal(dashboard.campaigns.length, 1);
  assert.equal(dashboard.recentRejections.length, 0);
  assert.equal("redirectUri" in dashboard.gmail, false);
});

test("worker loop: stays alive between long polls, records heartbeat, and stops promptly", async () => {
  await fresh();
  const controller = new AbortController();
  const logs: string[] = [];
  const loop = worker.runWorkerLoop({
    workerId: "test-loop-worker",
    pollMs: 60_000,
    timeBudgetMs: 1_000,
    jobTimeBudgetMs: 1_000,
    maxJobs: 1,
    signal: controller.signal,
    log: (level, message) => {
      logs.push(`${level}:${message}`);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const abortedAt = Date.now();
  controller.abort();
  await loop;
  assert.ok(Date.now() - abortedAt < 2_000, "abort should interrupt the idle poll promptly");
  assert.equal(await setting("worker_heartbeat_id"), "test-loop-worker");
  assert.ok(await setting("worker_heartbeat_at"));
  assert.ok(logs.some((line) => line.includes("Worker started")));
  assert.ok(logs.some((line) => line.includes("automatic daily workflow")));
  assert.ok(logs.some((line) => line.includes("Worker stopped")));
});

test("AI provider: built-in fallback is safe, Gemini request is mocked, errors/unsafe copy fall back", async () => {
  await fresh();
  const restoreEnv = clearAiEnv("gemini");
  try {
    const brief = { industry: "Restaurants", country: "Nigeria", city: "Lagos", senderName: "Ada" };
    const fallback = await aiProvider.generateCampaignTemplate(brief);
    assert.equal(fallback.source, "fallback");
    assert.equal(fallback.provider, "template");
    assert.ok(fallback.warning?.includes("No Gemini API key"));
    assert.ok(fallback.subject.includes("{{business_name}}"));
    assert.ok(fallback.body.includes("{{unsubscribe_url}}"));
    assert.ok(fallback.body.includes("{{sender_name}}"));
    const withNotes = await aiProvider.generateCampaignTemplate({
      ...brief,
      notes: "Mention our free website consultation.\n",
    });
    assert.ok(withNotes.body.includes("Mention our free website consultation."));
    const withUnsafeNotes = await aiProvider.generateCampaignTemplate({
      ...brief,
      notes: "I visited your website and it looks outdated.",
    });
    assert.equal(withUnsafeNotes.source, "fallback");
    assert.equal(withUnsafeNotes.body.includes("I visited your website"), false);
    assert.ok(withUnsafeNotes.body.includes("{{unsubscribe_url}}"));
    assert.equal(aiProvider.normalizeAiNotes("  A\u0000B\r\n\r\n\r\nC  "), "AB\n\nC");
    assert.equal(aiProvider.normalizeAiNotes("x".repeat(900)).length, aiProvider.MAX_AI_NOTES_LENGTH);

    const safe = aiProvider.ensureTemplateSafety(
      "Hello {{business_name}}",
      "We build simple websites for local restaurants. Would you be open to a short chat?",
    );
    assert.ok(safe);
    assert.ok(safe.body.includes("{{unsubscribe_url}}"));
    assert.ok(safe.body.includes("{{sender_name}}"));
    assert.equal(
      aiProvider.ensureTemplateSafety(
        "Website for {{business_name}}",
        "I visited your website and it looks outdated. Unsubscribe: {{unsubscribe_url}}. Thanks, {{sender_name}}",
      ),
      null,
    );

    const status = await aiProvider.saveAiProviderSettings({
      provider: "gemini",
      model: "gemini-test",
      apiKey: "secret-test-key",
    });
    assert.equal(status.configured, true);
    assert.equal(status.keySource, "admin");
    assert.equal(status.model, "gemini-test");
    const settingsRow = await db.query<{ api_key_enc: string | null }>(
      "SELECT api_key_enc FROM ai_settings WHERE id = 'default'",
    );
    assert.ok(settingsRow[0]?.api_key_enc?.startsWith("v1."));
    assert.equal(settingsRow[0]?.api_key_enc?.includes("secret-test-key"), false);

    const calls: Array<{ url: string; key?: string; body?: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        key: headers["x-goog-api-key"],
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      subject: "A website for {{business_name}}?",
                      body:
                        "Hi {{business_name}}, I offer website development services for restaurants in Lagos. A simple mobile-friendly site can help customers find your menu and location.\n\nIf you would prefer not to hear from me, use {{unsubscribe_url}}.\n\nThanks,\n{{sender_name}}",
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const gemini = await aiProvider.generateCampaignTemplate(
      { ...brief, notes: "Mention our free website consultation and Lagos focus." },
      { fetchImpl: mockFetch, timeoutMs: 5_000 },
    );
    assert.equal(gemini.source, "gemini");
    assert.equal(gemini.provider, "gemini");
    assert.equal(gemini.model, "gemini-test");
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.url.includes("/models/gemini-test:generateContent"));
    assert.equal(calls[0]?.key, "secret-test-key");
    assert.ok(calls[0]?.body?.includes("Mention our free website consultation and Lagos focus."));
    assert.equal(gemini.subject, "A website for {{business_name}}?");

    const unsafeFetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      subject: "Hello {{business_name}}",
                      body:
                        "I visited your website and it looks broken. You should hire me. Unsubscribe: {{unsubscribe_url}}. Thanks, {{sender_name}}",
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const unsafe = await aiProvider.generateCampaignTemplate(brief, { fetchImpl: unsafeFetch, timeoutMs: 5_000 });
    assert.equal(unsafe.source, "fallback");
    assert.ok(unsafe.warning?.includes("unsafe"));

    const errorFetch = (async () =>
      new Response(JSON.stringify({ error: { message: "quota exceeded" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const failed = await aiProvider.generateCampaignTemplate(brief, { fetchImpl: errorFetch, timeoutMs: 5_000 });
    assert.equal(failed.source, "fallback");
    assert.ok(failed.warning?.includes("quota exceeded"));
    assert.ok(failed.body.includes("website development services"));

    const cleared = await aiProvider.saveAiProviderSettings({ clearApiKey: true });
    assert.equal(cleared.keySource, "none");
  } finally {
    restoreEnv();
  }
});

test("AI campaigns: target filtering, idempotent generation, preview, approval and regeneration", async () => {
  await fresh();
  const restoreEnv = clearAiEnv();
  try {
    await db.run("UPDATE campaigns SET status = 'paused' WHERE id = 'default'");
    await admin.runAdminAction("save_settings", { settings: { sender_name: "Ada Lovelace" } });
    await createTargetedLead({
      name: "Lagos Grill",
      email: "owner@lagosgrill.com",
      city: "Lagos",
      country: "Nigeria",
      tradeKey: "restaurant",
      category: "Restaurant",
    });
    await createTargetedLead({
      name: "Abuja Grill",
      email: "owner@abujagrill.com",
      city: "Abuja",
      country: "Nigeria",
      tradeKey: "restaurant",
      category: "Restaurant",
    });
    await createTargetedLead({
      name: "Lagos Plumber",
      email: "owner@lagosplumber.com",
      city: "Lagos",
      country: "Nigeria",
      tradeKey: "plumber",
      category: "Plumber",
    });
    await createTargetedLead({
      name: "Accra Grill",
      email: "owner@accragrill.com",
      city: "Lagos",
      country: "Ghana",
      tradeKey: "restaurant",
      category: "Restaurant",
    });

    const saved = await admin.runAdminAction("save_ai_settings", {
      provider: "template",
      model: "built-in-template-v1",
      targetCountry: "Nigeria",
      targetCity: "Lagos",
      targetIndustry: "Restaurants",
      notes: "  Mention our free website consultation and Lagos focus.  ",
      autopilot: false,
    });
    assert.equal((saved.result as { autopilot: boolean }).autopilot, false);
    assert.equal((saved.result as { target: { city: string } }).target.city, "Lagos");
    assert.equal(
      (saved.result as { notes: string }).notes,
      "Mention our free website consultation and Lagos focus.",
    );
    assert.equal(await setting("ai_target_industry"), "Restaurants");
    assert.equal(await setting("ai_notes"), "Mention our free website consultation and Lagos focus.");

    assert.equal(
      await campaigns.countEligibleLeadsForTarget({
        kind: "ai",
        target_country: "Nigeria",
        target_city: "Lagos",
        target_industry: "Restaurants",
      }),
      1,
    );

    const generated = await admin.runAdminAction("generate_ai_campaign", {});
    const aiCampaign = generated.result.campaign as { id: string; status: string; generation_day: string };
    const aiTemplate = generated.result.template as { subject: string; body: string };
    assert.equal(aiCampaign.status, "draft");
    assert.equal(generated.result.created, true);
    assert.equal(generated.processQueue, false);
    assert.ok(aiTemplate.subject.includes("{{business_name}}"));
    assert.ok(aiTemplate.body.includes("{{unsubscribe_url}}"));
    assert.ok(aiTemplate.body.includes("{{sender_name}}"));
    assert.ok(aiTemplate.body.includes("Mention our free website consultation and Lagos focus."));

    const generatedAgain = await admin.runAdminAction("generate_ai_campaign", {});
    assert.equal(generatedAgain.result.created, false);
    assert.equal((generatedAgain.result.campaign as { id: string }).id, aiCampaign.id);
    assert.equal(await count("SELECT COUNT(*) AS n FROM campaigns WHERE kind = 'ai'"), 1);
    assert.equal(await count("SELECT COUNT(*) AS n FROM email_templates"), 2);
    await campaigns.generateCampaignMessages({ limit: 10 });
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE campaign_id = ?", [aiCampaign.id]),
      0,
      "draft campaigns never queue messages",
    );

    const previewResult = await admin.runAdminAction("preview_ai_campaign", {});
    const preview = previewResult.result.preview as {
      messages: Array<{ email: string; businessName: string; subject: string; body: string; sample: boolean }>;
    };
    assert.equal(preview.messages.length, 1);
    assert.equal(preview.messages[0]?.email, "owner@lagosgrill.com");
    assert.equal(preview.messages[0]?.businessName, "Lagos Grill");
    assert.equal(preview.messages[0]?.sample, false);
    assert.ok(preview.messages[0]?.subject.includes("Lagos Grill"));
    assert.ok(preview.messages[0]?.body.includes("Lagos Grill"));
    assert.ok(preview.messages[0]?.body.includes("Ada Lovelace"));
    assert.ok(preview.messages[0]?.body.includes("Mention our free website consultation and Lagos focus."));
    assert.ok(preview.messages[0]?.body.includes("https://aplify.test/api/unsubscribe?token="));

    const approved = await admin.runAdminAction("approve_ai_campaign", { campaignId: aiCampaign.id });
    assert.equal((approved.result.campaign as { status: string }).status, "active");
    assert.equal(approved.processQueue, true);
    const processed = await worker.processDueJobs({
      workerId: "test-worker",
      maxJobs: 2,
      timeBudgetMs: 5_000,
      jobTimeBudgetMs: 5_000,
    });
    assert.ok(processed.completed >= 1);
    const queued = await db.query<{ email: string; subject: string; body: string }>(
      "SELECT email, subject, body FROM outreach_messages WHERE campaign_id = ?",
      [aiCampaign.id],
    );
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.email, "owner@lagosgrill.com");
    assert.ok(queued[0]?.subject.includes("Lagos Grill"));
    assert.ok(queued[0]?.body.includes("Lagos Grill"));
    assert.ok(queued[0]?.body.includes("Ada Lovelace"));
    assert.ok(queued[0]?.body.includes("https://aplify.test/api/unsubscribe?token="));

    const dashboard = await workflow.getDashboardData();
    assert.equal(dashboard.aiCampaigns.todayCampaign?.id, aiCampaign.id);
    assert.equal(dashboard.aiCampaigns.todayCampaign?.metrics.queued, 1);
    assert.equal(dashboard.aiCampaigns.availableLeads, 0);
    assert.equal(dashboard.aiCampaigns.autopilot, false);
    assert.equal(dashboard.aiCampaigns.status.provider, "template");
    assert.equal(dashboard.aiCampaigns.notes, "Mention our free website consultation and Lagos focus.");

    const regenerated = await admin.runAdminAction("regenerate_ai_campaign", { campaignId: aiCampaign.id });
    assert.equal(regenerated.result.refreshed, true);
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE campaign_id = ?", [aiCampaign.id]),
      0,
      "unsent queued messages are removed when copy is regenerated",
    );
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM outreach_history WHERE campaign_id = ?", [aiCampaign.id]),
      0,
    );
    await worker.processDueJobs({
      workerId: "test-worker",
      maxJobs: 2,
      timeBudgetMs: 5_000,
      jobTimeBudgetMs: 5_000,
    });
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE campaign_id = ?", [aiCampaign.id]),
      1,
    );
    assert.equal(await count("SELECT COUNT(*) AS n FROM campaigns WHERE kind = 'ai'"), 1);
  } finally {
    restoreEnv();
  }
});

test("AI campaign autopilot: daily generation activates and reruns without duplicates", async () => {
  await fresh();
  const restoreEnv = clearAiEnv();
  try {
    await db.run("UPDATE campaigns SET status = 'paused' WHERE id = 'default'");
    await admin.runAdminAction("save_settings", { settings: { sender_name: "Ada" } });
    await createTargetedLead({
      name: "Autopilot Diner",
      email: "owner@autopilotdiner.com",
      city: "Lagos",
      country: "Nigeria",
      tradeKey: "restaurant",
      category: "Restaurant",
    });

    await assert.rejects(
      () => admin.runAdminAction("save_ai_settings", { targetCountry: "Mars" }),
      admin.ActionError,
    );
    await assert.rejects(
      () => admin.runAdminAction("save_ai_settings", { targetIndustry: "   " }),
      admin.ActionError,
    );
    await assert.rejects(
      () => admin.runAdminAction("save_ai_settings", { notes: 123 }),
      admin.ActionError,
    );

    const enabled = await admin.runAdminAction("save_ai_settings", {
      provider: "template",
      model: "built-in-template-v1",
      targetCountry: "Nigeria",
      targetCity: "Lagos",
      targetIndustry: "Restaurants",
      autopilot: true,
    });
    assert.equal((enabled.result as { autopilot: boolean }).autopilot, true);
    assert.equal(enabled.processQueue, true);
    assert.ok((enabled.result as { job: { id: string } }).job.id);
    assert.equal(await setting("ai_autopilot"), "true");

    const processed = await worker.processDueJobs({
      workerId: "test-worker",
      maxJobs: 2,
      timeBudgetMs: 5_000,
      jobTimeBudgetMs: 5_000,
    });
    assert.ok(processed.completed >= 1);
    const rows = await db.query<{ id: string; status: string; approved_by: string }>(
      "SELECT id, status, approved_by FROM campaigns WHERE kind = 'ai'",
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "active");
    assert.equal(rows[0]?.approved_by, "autopilot");
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE campaign_id = ?", [rows[0]!.id]),
      1,
    );

    const again = await admin.runAdminAction("generate_ai_campaign", {});
    assert.equal(again.result.created, false);
    assert.equal((again.result.campaign as { id: string }).id, rows[0]?.id);
    assert.ok((again.result as { job: { id: string } | null }).job?.id);
    await worker.processDueJobs({
      workerId: "test-worker",
      maxJobs: 2,
      timeBudgetMs: 5_000,
      jobTimeBudgetMs: 5_000,
    });
    assert.equal(await count("SELECT COUNT(*) AS n FROM campaigns WHERE kind = 'ai'"), 1);
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM outreach_messages WHERE campaign_id = ?", [rows[0]!.id]),
      1,
    );
    assert.equal(await count("SELECT COUNT(*) AS n FROM outreach_history WHERE campaign_id = ?", [rows[0]!.id]), 1);

    const paused = await admin.runAdminAction("set_ai_campaign_status", {
      campaignId: rows[0]!.id,
      status: "paused",
    });
    assert.equal((paused.result.campaign as { status: string }).status, "paused");
    assert.equal(paused.processQueue, false);
    await assert.rejects(
      () => admin.runAdminAction("set_ai_campaign_status", { campaignId: "missing", status: "active" }),
      admin.ActionError,
    );
  } finally {
    restoreEnv();
  }
});

test("bulk discovery: validation, persistent run, pause/resume/cancel and cooperative checkpoint stop", async () => {
  await fresh();
  assert.throws(() => bulk.normalizeBulkInput({ country: "Mars" }), /Country must be/);
  assert.throws(
    () => bulk.normalizeBulkInput({ country: "Nigeria", source: "osm", city: "Atlantis" }),
    /supported city/,
  );
  assert.throws(() => bulk.normalizeBulkInput({ country: "Nigeria", target: 0 }), /positive number/);
  const normalized = bulk.normalizeBulkInput({
    country: "NG",
    city: "Lagos",
    industry: "Restaurants",
    source: "overture",
    target: 50_000,
  });
  assert.equal(normalized.country, "Nigeria");
  assert.equal(normalized.countryCode, "NG");
  assert.equal(normalized.target, 50_000);

  await assert.rejects(
    () => admin.runAdminAction("start_bulk_discovery", { country: "Mars" }),
    admin.ActionError,
  );
  const started = await admin.runAdminAction("start_bulk_discovery", {
    country: "Nigeria",
    city: "Lagos",
    industry: "Restaurants",
    target: 20_000,
    source: "auto",
  });
  const run = started.result.run as { id: string; status: string; job_id: string };
  const job = started.result.job as { id: string; status: string; type: string };
  assert.equal(started.result.created, true);
  assert.equal(started.processQueue, true);
  assert.equal(job.type, "discovery");
  assert.equal(job.status, "pending");
  assert.equal(run.status, "pending");
  assert.equal(run.job_id, job.id);

  const deduped = await admin.runAdminAction("start_bulk_discovery", {
    country: "Nigeria",
    city: "Lagos",
    industry: "Restaurants",
    target: 20_000,
    source: "auto",
  });
  assert.equal(deduped.result.deduped, true);
  assert.equal((deduped.result.run as { id: string }).id, run.id);
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE type = 'discovery'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM discovery_runs"), 1);

  const paused = await admin.runAdminAction("pause_job", { jobId: job.id });
  assert.equal((paused.result.job as { status: string }).status, "paused");
  assert.equal(await count("SELECT COUNT(*) AS n FROM discovery_runs WHERE id = ? AND status = 'paused'", [run.id]), 1);

  const resumed = await admin.runAdminAction("resume_job", { jobId: job.id });
  assert.equal((resumed.result.job as { status: string }).status, "pending");
  assert.equal(resumed.processQueue, true);
  assert.equal(await count("SELECT COUNT(*) AS n FROM discovery_runs WHERE id = ? AND status = 'pending'", [run.id]), 1);

  const cancelled = await admin.runAdminAction("cancel_job", { jobId: job.id });
  assert.equal((cancelled.result.job as { status: string }).status, "cancelled");
  const cancelledRun = await db.query<{ status: string; finished_at: string | null }>(
    "SELECT status, finished_at FROM discovery_runs WHERE id = ?",
    [run.id],
  );
  assert.equal(cancelledRun[0]?.status, "cancelled");
  assert.ok(cancelledRun[0]?.finished_at);
  assert.equal(await bulk.getActiveBulkRun(), null);

  // Cooperative handler stops before any source request when the job is paused.
  const run2 = await bulk.createBulkDiscoveryRun({
    country: "Nigeria",
    city: "Lagos",
    industry: "Restaurants",
    target: 100,
    source: "auto",
  });
  let checkpoints = 0;
  const outcome = await bulk.runBulkDiscoveryJob(
    {
      jobId: "fake_job",
      deadline: Date.now() + 5_000,
      log: () => {},
      checkpoint: async () => {
        checkpoints += 1;
      },
      control: async () => "paused",
    },
    { runId: run2.id },
  );
  assert.equal(outcome.complete, false);
  assert.equal(outcome.summary.state, "paused");
  assert.equal(checkpoints, 0);
  assert.equal(
    await count("SELECT COUNT(*) AS n FROM discovery_runs WHERE id = ? AND status = 'paused'", [run2.id]),
    1,
  );
  const activeAfterStop = await bulk.getActiveBulkRun();
  assert.equal(activeAfterStop?.id, run2.id);

  await assert.rejects(
    () => admin.runAdminAction("pause_job", { jobId: "missing" }),
    admin.ActionError,
  );
});

test("V5 discovery enrichment: extracts public emails and honors robots/same-site boundaries", async () => {
  assert.deepEqual(
    enrichment.extractEmailsFromHtml(
      `<a href="mailto:Owner%40Acme.co?subject=Hello">Email us</a><p>Plain: hello@acme.co</p><img src="x.png">`,
      "https://acme.co/contact",
    ).map((entry) => entry.email).sort(),
    ["hello@acme.co", "owner@acme.co"],
  );
  assert.equal(
    enrichment.extractEmailsFromHtml(`<a href="mailto:test@example.com">x</a>`, "https://acme.co/").length,
    0,
  );

  const blockedFetch = (async (input: RequestInfo | URL) => {
    assert.ok(String(input).endsWith("/robots.txt"));
    return new Response("User-agent: *\nDisallow: /", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }) as typeof fetch;
  const blocked = await enrichment.discoverBusinessContactEmails("https://blocked.example", {
    fetchImpl: blockedFetch,
  });
  assert.equal(blocked.robotsBlocked, true);
  assert.equal(blocked.pagesChecked, 0);
  assert.equal(blocked.emails.length, 0);

  const fetchedUrls: string[] = [];
  const contactFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url.endsWith("/robots.txt")) {
      return new Response("User-agent: *\nAllow: /", { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (url.endsWith("/contact")) {
      return new Response(`<html><body><a href="mailto:hello@acme.co">Hello</a></body></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(
      `<html><body><a href="/contact">Contact</a><a href="/outside">Outside</a>owner@acme.co</body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  }) as typeof fetch;
  const result = await enrichment.discoverBusinessContactEmails("https://acme.co/", { fetchImpl: contactFetch });
  assert.equal(result.robotsBlocked, false);
  assert.equal(result.pagesChecked, 2);
  assert.deepEqual(result.emails.map((entry) => entry.email).sort(), ["hello@acme.co", "owner@acme.co"]);
  assert.ok(fetchedUrls.some((url) => url.endsWith("/contact")));
  assert.equal(fetchedUrls.some((url) => url.endsWith("/outside")), false);
});

test("V5 verification provider: maps explicit statuses and reports missing configuration", async () => {
  const restoreEnv = setTestEnv({
    EMAIL_VERIFICATION_PROVIDER: "generic_http",
    EMAIL_VERIFICATION_PROVIDER_API_URL: "https://provider.test/verify",
  });
  try {
    const providerFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string };
      const local = (body.email ?? "").split("@")[0] ?? "";
      const status = local.startsWith("valid")
        ? "deliverable"
        : local.startsWith("bad")
          ? "undeliverable"
          : local.startsWith("catch")
            ? "accept_all"
            : "error";
      return new Response(JSON.stringify({ status }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const valid = await verificationProvider.runExternalVerificationProvider("valid@acme.co", { fetchImpl: providerFetch });
    assert.equal(valid?.status, "valid");
    assert.equal(valid?.provider, "generic_http");
    const invalid = await verificationProvider.runExternalVerificationProvider("bad@acme.co", { fetchImpl: providerFetch });
    assert.equal(invalid?.status, "invalid");
    const catchAll = await verificationProvider.runExternalVerificationProvider("catch@acme.co", { fetchImpl: providerFetch });
    assert.equal(catchAll?.status, "catch_all");
    const error = await verificationProvider.runExternalVerificationProvider("error@acme.co", { fetchImpl: providerFetch });
    assert.equal(error?.status, "provider_error");
    assert.equal(error?.retryable, true);

    process.env.EMAIL_VERIFICATION_PROVIDER_API_URL = "";
    const missing = await verificationProvider.runExternalVerificationProvider("valid@acme.co");
    assert.equal(missing?.status, "provider_error");
    assert.equal(missing?.outcome, "provider_not_configured");

    process.env.EMAIL_VERIFICATION_PROVIDER_API_URL = "https://provider.test/verify?mode=full";
    process.env.EMAIL_VERIFICATION_PROVIDER_METHOD = "GET";
    process.env.EMAIL_VERIFICATION_PROVIDER_KEY_QUERY_PARAM = "apikey";
    process.env.EMAIL_VERIFICATION_PROVIDER_STATUS_PATH = "data.deliverability";
    const getFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      assert.equal(init?.method, "GET");
      assert.equal(url.searchParams.get("email"), "get@acme.co");
      assert.equal(url.searchParams.get("apikey"), "secret-key");
      return new Response(JSON.stringify({ data: { deliverability: "deliverable" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    process.env.EMAIL_VERIFICATION_PROVIDER_API_KEY = "secret-key";
    const getResult = await verificationProvider.runExternalVerificationProvider("get@acme.co", { fetchImpl: getFetch });
    assert.equal(getResult?.status, "valid");

    const easyFetch = (async () => new Response(JSON.stringify({
      email: "easy@gmail.com",
      valid: true,
      valid_mx: true,
      disposable: false,
      role: false,
      catch_all: false,
      score: 60,
      inbox_exists: false,
      inbox_check_enabled: false,
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const easyResult = await verificationProvider.runExternalVerificationProvider("easy@gmail.com", { fetchImpl: easyFetch });
    assert.equal(easyResult?.provider, "easyemailapi");
    assert.equal(easyResult?.status, "risky");
    assert.equal(easyResult?.outcome, "mx_valid_inbox_check_disabled");
  } finally {
    restoreEnv();
  }

  assert.equal(verificationProvider.statusFromSmtpOutcome("accepted", true, false), "valid");
  assert.equal(verificationProvider.statusFromSmtpOutcome("catch_all", false, false), "catch_all");
  assert.equal(verificationProvider.statusFromStageReason("NXDOMAIN"), "invalid");
});

test("V5 re-verification: fresh cache is skipped, expired validates, invalid suppresses", async () => {
  await fresh();
  const restoreEnv = setTestEnv({
    EMAIL_VERIFICATION_PROVIDER: undefined,
    EMAIL_VERIFICATION_PROVIDER_API_URL: undefined,
  });
  type LeadRow = {
    id: string;
    email: string;
    business_key: string;
    status: string;
    email_status: string;
    verification_expires_at: string | null;
    expires_at: string;
    qualification_score: number;
  };
  try {
    const freshLead = await createEligibleLead("Fresh Verify Co", "fresh@verify.co");
    const [freshRow] = await db.query<LeadRow>("SELECT * FROM leads WHERE id = ?", [freshLead.leadId]);
    assert.ok(freshRow);
    const noDns: import("@/lib/verification/dns").DnsResolver = {
      resolve: async () => {
        throw new Error("Fresh lead must not trigger DNS");
      },
    };
    const cached = await reverify.reverifyLead(freshRow, { deps: { resolver: noDns } });
    assert.equal(cached.outcome, "fresh");

    const staleLead = await createEligibleLead("Stale Verify Co", "stale@verify.co");
    const past = daysAgo(2);
    await db.run("UPDATE leads SET verification_expires_at = ?, expires_at = ? WHERE id = ?", [past, past, staleLead.leadId]);
    const [staleRow] = await db.query<LeadRow>("SELECT * FROM leads WHERE id = ?", [staleLead.leadId]);
    const verified = await reverify.reverifyLead(staleRow, {
      deps: { resolver: mxResolver(["mx.verify.co"]), smtpProbe: async () => smtpResult("accepted") },
    });
    assert.equal(verified.outcome, "verified");
    const [verifiedRow] = await db.query<{ email_status: string; verification_expires_at: string }>(
      "SELECT email_status, verification_expires_at FROM leads WHERE id = ?",
      [staleLead.leadId],
    );
    assert.equal(verifiedRow.email_status, "valid");
    assert.ok(Date.parse(verifiedRow.verification_expires_at) > Date.now());

    const badLead = await createEligibleLead("Bad Verify Co", "bad@verify.co");
    await db.run("UPDATE leads SET verification_expires_at = ?, expires_at = ? WHERE id = ?", [past, past, badLead.leadId]);
    const [badRow] = await db.query<LeadRow>("SELECT * FROM leads WHERE id = ?", [badLead.leadId]);
    const invalid = await reverify.reverifyLead(badRow, {
      deps: { resolver: mxResolver([], { status: 3 }) },
    });
    assert.equal(invalid.outcome, "invalid");
    assert.equal(invalid.status, "invalid");
    assert.equal(
      await count("SELECT COUNT(*) AS n FROM suppressions WHERE email = ? AND reason = 'invalid_email'", ["bad@verify.co"]),
      1,
    );

    const preflight = await reverify.ensureLeadFreshForSend("missing@verify.co");
    assert.equal(preflight.ok, false);
    assert.equal(preflight.outcome, "missing_lead");
  } finally {
    restoreEnv();
  }
});

test("V5 deliverability: records SPF/DKIM/DMARC, blocks high risk, and guard can be disabled", async () => {
  await fresh();
  const authResolver: import("@/lib/verification/dns").DnsResolver = {
    async resolve(name, type) {
      if (type === "TXT" && name === "example.com") {
        return { status: 0, records: [{ type: 16, name, data: "v=spf1 -all" }] };
      }
      if (type === "TXT" && name === "_dmarc.example.com") {
        return { status: 0, records: [{ type: 16, name, data: "v=DMARC1; p=reject" }] };
      }
      if (type === "CNAME" && name === "google._domainkey.example.com") {
        return { status: 0, records: [{ type: 5, name, data: "google._domainkey.example.test" }] };
      }
      return { status: 0, records: [] };
    },
  };
  const health = await deliverability.checkSenderHealth({ domain: "example.com", resolver: authResolver });
  assert.equal(health.spf, "present");
  assert.equal(health.dkim, "present");
  assert.equal(health.dmarc, "present");
  assert.equal(health.risk, "low");
  assert.equal((await deliverability.getSenderHealth()).domain, "example.com");

  const restoreEnv = setTestEnv({ SENDER_DOMAIN: "bad.example" });
  try {
    const emptyResolver: import("@/lib/verification/dns").DnsResolver = {
      resolve: async () => ({ status: 0, records: [] }),
    };
    const high = await deliverability.runDeliverabilityCheck({ resolver: emptyResolver });
    assert.equal(high.risk, "high");
    assert.equal(await automation.isAutomationPaused(), true);
    assert.equal((await deliverability.isSendingBlockedByDeliverability()).blocked, true);
    assert.ok(await count("SELECT COUNT(*) AS n FROM notifications WHERE type = 'deliverability_pause'") >= 1);
    await db.setSetting("deliverability_guard_enabled", "false");
    assert.equal((await deliverability.isSendingBlockedByDeliverability()).blocked, false);
  } finally {
    restoreEnv();
  }
});

test("V5 notifications: durable de-duplication, listing and read state", async () => {
  await fresh();
  const first = await notifications.notify({ type: "info", title: "One", message: "Message", dedupeKey: "same-key" });
  const second = await notifications.notify({ type: "info", title: "Two", message: "Again", dedupeKey: "same-key" });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(await notifications.unreadNotificationCount(), 1);
  assert.equal((await notifications.listNotifications(10)).length, 1);
  await notifications.markNotificationsRead();
  assert.equal(await notifications.unreadNotificationCount(), 0);
});

test("V5 autonomy filters and cycle keys: regions/countries/industries resolve without silent worldwide fallback", async () => {
  await fresh();
  const all = await autonomy.getDiscoveryFilters();
  assert.ok(all.countryCodes.length >= 18);
  assert.ok(all.places.length >= 40);
  assert.equal(autonomy.cycleKeyFor(new Date("2026-01-01T00:30:00.000Z"), 12), "2026-01-01T00");
  assert.equal(autonomy.cycleKeyFor(new Date("2026-01-01T13:30:00.000Z"), 12), "2026-01-01T12");
  assert.equal(autonomy.nextCycleAt(new Date("2026-01-01T13:30:00.000Z"), 12), "2026-01-02T00:00:00.000Z");

  await db.setSetting("discovery_regions", JSON.stringify(["Asia"]));
  await db.setSetting("discovery_country_codes", "");
  const asia = await autonomy.getDiscoveryFilters();
  assert.ok(asia.countryCodes.includes("IN"));
  assert.ok(asia.places.every((place) => {
    const country = asia.countries.includes(place.country);
    return country;
  }));
  assert.ok(asia.places.length > 0);

  await db.setSetting("discovery_regions", JSON.stringify(["Europe"]));
  await db.setSetting("discovery_country_codes", JSON.stringify(["NG", "US"]));
  const conflicting = await autonomy.getDiscoveryFilters();
  assert.deepEqual(conflicting.countryCodes, []);
  assert.deepEqual(conflicting.places, []);
});

test("V5 campaign qualification: strict mode excludes websites; any-legitimate includes them", async () => {
  await fresh();
  const lead = await createEligibleLead("Website Mode Co", "hello@website-mode.co");
  await db.run("UPDATE leads SET website_status = 'has_website' WHERE id = ?", [lead.leadId]);
  await db.run("UPDATE businesses SET website_status = 'has_website' WHERE id = ?", [lead.businessId]);

  const strict = await campaigns.findEligibleLeadsForCampaign({ qualification_mode: "no_website" }, 10);
  assert.equal(strict.length, 0);
  const anyMode = await campaigns.findEligibleLeadsForCampaign({ qualification_mode: "any_legitimate" }, 10);
  assert.equal(anyMode.length, 1);
  assert.equal(anyMode[0]?.email, "hello@website-mode.co");
});

test("V5 automation cycles: idempotent bucket, bounded child fan-out and discovery/sending toggles", async () => {
  await fresh();
  const first = await worker.ensureAutomationCycle("test", new Date("2026-02-03T04:00:00.000Z"));
  const second = await worker.ensureAutomationCycle("test", new Date("2026-02-03T04:30:00.000Z"));
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.cycleKey, "2026-02-03T00");

  const run = await worker.processDueJobs({ workerId: "cycle-test", maxJobs: 1, timeBudgetMs: 5_000, jobTimeBudgetMs: 2_000 });
  assert.equal(run.completed + run.rescheduled >= 1, true);
  const children = await db.query<{ type: string }>(
    "SELECT type FROM jobs WHERE dedupe_key LIKE ? ORDER BY priority",
    [`cycle:${first.cycleKey}:%`],
  );
  assert.deepEqual(
    children.map((child) => child.type),
    [
      "discovery",
      "website_qualification",
      "website_enrichment",
      "verification",
      "lead_reverification",
      "deliverability_check",
      "gmail_sync",
      "campaign_generation",
      "gmail_send",
      "cleanup",
    ],
  );
  assert.equal(await count("SELECT COUNT(*) AS n FROM scheduler_cycles WHERE cycle_key = ?", [first.cycleKey]), 1);

  await fresh();
  await db.setSetting("discovery_enabled", "false");
  await db.setSetting("sending_enabled", "false");
  const toggled = await worker.ensureAutomationCycle("test", new Date("2026-02-04T04:00:00.000Z"));
  await worker.processDueJobs({ workerId: "cycle-test", maxJobs: 1, timeBudgetMs: 5_000, jobTimeBudgetMs: 2_000 });
  const toggledChildren = await db.query<{ type: string }>(
    "SELECT type FROM jobs WHERE dedupe_key LIKE ?",
    [`cycle:${toggled.cycleKey}:%`],
  );
  const types = toggledChildren.map((child) => child.type);
  assert.equal(types.includes("discovery"), false);
  assert.equal(types.includes("gmail_send"), false);
  assert.ok(types.includes("verification"));
});

test("V5 dashboard aggregation and admin settings expose autonomous controls", async () => {
  await fresh();
  await createEligibleLead("Dashboard V5 Co", "dashboard@v5.co");
  await notifications.notify({ type: "qualified_reply", title: "Reply", message: "Interested", dedupeKey: "dash-reply" });

  const data = await workflow.getDashboardData();
  assert.equal(data.prospects.target, 1000);
  assert.equal(data.prospects.qualified, 1);
  assert.equal(data.prospects.verifiedValid, 1);
  assert.equal(data.leads[0]?.email_status, "valid");
  assert.equal(data.leads[0]?.outreach_status, "not_contacted");
  assert.ok(Array.isArray(data.scheduler.cycles));
  assert.equal(data.scheduler.cycleHours, 12);
  assert.equal(data.deliverability.guardEnabled, true);
  assert.equal(data.notifications.length, 1);
  assert.equal(data.unreadNotifications, 1);
  assert.ok(data.counts.leads.byEmailStatus.valid >= 1);

  await admin.runAdminAction("save_settings", {
    settings: {
      hourly_send_limit: "7",
      max_emails_per_prospect: "3",
      verification_expiry_days: "21",
      qualification_min_score: "65",
      prospect_target: "1200",
      discovery_enabled: "false",
      sending_enabled: "false",
      deliverability_guard_enabled: "false",
      automation_cycle_hours: "6",
      automation_window_minutes: "90",
      discovery_regions: "Africa, Europe",
      discovery_country_codes: "NG, DE",
      discovery_industries: "plumber, bakery",
    },
  });
  assert.equal(await setting("hourly_send_limit"), "7");
  assert.equal(await setting("max_emails_per_prospect"), "3");
  assert.equal(await setting("verification_expiry_days"), "21");
  assert.equal(await setting("prospect_target"), "1200");
  assert.equal(await setting("discovery_enabled"), "false");
  assert.deepEqual(JSON.parse(await setting("discovery_regions")), ["Africa", "Europe"]);
  assert.deepEqual(JSON.parse(await setting("discovery_country_codes")), ["NG", "DE"]);
  assert.deepEqual(JSON.parse(await setting("discovery_industries")), ["plumber", "bakery"]);

  await admin.runAdminAction("save_ai_settings", {
    provider: "template",
    model: "built-in-template-v1",
    targetCountry: "Kenya",
    targetCity: "Nairobi",
    targetIndustry: "Plumbers",
    notes: "Use verified local facts only.",
    campaignGoal: "Start a conversation",
    campaignConstraints: "No fabricated claims",
    autopilot: false,
  });
  assert.equal(await setting("ai_target_country"), "Kenya");
  assert.equal(await setting("ai_campaign_goal"), "Start a conversation");
  assert.equal(await setting("ai_campaign_constraints"), "No fabricated claims");
});

test("V5 reply classification: intent, opt-out and out-of-office are conservative", () => {
  assert.equal(gmail.classifyReply("Yes, I am interested. Can we schedule a call?"), "interested");
  assert.equal(gmail.classifyReply("Please unsubscribe me from this list."), "unsubscribe");
  assert.equal(gmail.classifyReply("I am out of office until next week."), "out_of_office");
  assert.equal(gmail.classifyReply("Not interested, thanks."), "not_interested");
  assert.equal(gmail.classifyReply("Please contact my colleague in operations."), "referral");
  assert.equal(gmail.classifyReply("Can you send more information about pricing?"), "info_request");
  assert.equal(gmail.classifyReply("Thanks for the note."), "other");
});

test("legacy V1 database resets to a clean V3 schema without importing records", async () => {
  await db.closeDb();
  const legacyPath = join(tempDir, "legacy.db");
  const { DatabaseSync } = await import("node:sqlite");
  const legacy = new DatabaseSync(legacyPath);
  try {
    legacy.exec(`
      CREATE TABLE businesses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        city TEXT, country TEXT, country_code TEXT, region TEXT,
        category TEXT, trade_key TEXT, website TEXT, phone TEXT, address TEXT,
        lat REAL, lon REAL, source TEXT, source_record_id TEXT, source_license TEXT, source_url TEXT,
        website_checked_at TEXT, discovered_at TEXT, created_at TEXT, updated_at TEXT,
        email TEXT, email_source TEXT
      );
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE crawl_jobs (id TEXT PRIMARY KEY);
      CREATE TABLE search_events (id INTEGER PRIMARY KEY);
      CREATE TABLE campaigns (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
        daily_limit INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE outreach_messages (
        id TEXT PRIMARY KEY, campaign_id TEXT, business_id TEXT NOT NULL, email TEXT NOT NULL,
        subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
        scheduled_at TEXT, sent_at TEXT, error TEXT, created_at TEXT NOT NULL
      );
    `);
    const insert = legacy.prepare(
      `INSERT INTO businesses (id, name, city, country, website, email, email_source, source, source_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'osm', 'https://osm.test/node/1', ?, ?)`,
    );
    const now = ISO();
    insert.run("old_biz_1", "Legacy Bakery", "Lagos", "Nigeria", null, "Owner@Legacy.com", "osm", now, now);
    insert.run("old_biz_2", "Legacy Bakery", "Lagos", "Nigeria", null, "dup@legacy.com", "osm", now, now);
    insert.run("old_biz_3", "Legacy Website Co", "Abuja", "Nigeria", "https://legacyweb.com", "site@legacyweb.com", "osm", now, now);
  } finally {
    legacy.close();
  }

  try {
    process.env.APLIFY_DB_URL = `file:${legacyPath}`;
    await db.ensureDb();

    assert.equal(await setting("schema_version"), "5");
    assert.equal(await count("SELECT COUNT(*) AS n FROM businesses"), 0, "legacy records are purged, never imported");
    assert.equal(await count("SELECT COUNT(*) AS n FROM leads"), 0, "legacy emails are not treated as verified leads");
    assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue"), 0);
    const leftover = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'crawl_jobs', 'search_events', 'businesses_v1', 'oauth_states')",
    );
    assert.equal(leftover.length, 0);
    const messageCols = await db.query<{ name: string }>("PRAGMA table_info(outreach_messages)");
    assert.ok(messageCols.some((col) => col.name === "business_key"));
    assert.ok(messageCols.some((col) => col.name === "rfc_message_id"));
    const campaignCols = await db.query<{ name: string }>("PRAGMA table_info(campaigns)");
    assert.ok(campaignCols.some((col) => col.name === "template_id"));
  } finally {
    await db.closeDb();
    process.env.APLIFY_DB_URL = originalDbUrl;
  }
});

test("a stale half-migrated database with businesses_v1 is reset cleanly", async () => {
  await db.closeDb();
  const halfPath = join(tempDir, "half-migrated.db");
  const { DatabaseSync } = await import("node:sqlite");
  const legacy = new DatabaseSync(halfPath);
  try {
    legacy.exec(`
      CREATE TABLE businesses_v1 (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT, country TEXT, country_code TEXT,
        region TEXT, category TEXT, trade_key TEXT, website TEXT, phone TEXT, address TEXT,
        lat REAL, lon REAL, source TEXT, source_record_id TEXT, source_license TEXT, source_url TEXT,
        website_checked_at TEXT, discovered_at TEXT, created_at TEXT, updated_at TEXT,
        email TEXT, email_source TEXT
      );
      CREATE TABLE campaigns (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
        daily_limit INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE outreach_messages (
        id TEXT PRIMARY KEY, campaign_id TEXT, business_id TEXT NOT NULL, email TEXT NOT NULL,
        subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
        scheduled_at TEXT, sent_at TEXT, error TEXT, created_at TEXT NOT NULL
      );
    `);
    const now = ISO();
    legacy
      .prepare(
        `INSERT INTO businesses_v1 (id, name, city, country, website, email, source, source_url, created_at, updated_at)
         VALUES ('half_1', 'Half Co', 'Lagos', 'Nigeria', NULL, 'owner@half.com', 'osm', 'https://osm.test/1', ?, ?)`,
      )
      .run(now, now);
  } finally {
    legacy.close();
  }

  try {
    process.env.APLIFY_DB_URL = `file:${halfPath}`;
    await db.ensureDb();
    assert.equal(await setting("schema_version"), "5");
    assert.equal(await count("SELECT COUNT(*) AS n FROM businesses"), 0);
    assert.equal(await count("SELECT COUNT(*) AS n FROM email_verification_queue"), 0);
    assert.equal(await count("SELECT COUNT(*) AS n FROM leads"), 0);
    assert.equal(await count("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'businesses_v1'"), 0);
  } finally {
    await db.closeDb();
    process.env.APLIFY_DB_URL = originalDbUrl;
  }
});

// ── Runner ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

for (const entry of tests) {
  try {
    await entry.fn();
    passed += 1;
    console.log(`  PASS  ${entry.name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${entry.name}`);
    console.error(error instanceof Error ? error.stack ?? error.message : error);
  }
}

try {
  await db.closeDb();
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
else if (!existsSync(testDbPath)) {
  // Temp database removed after successful close; nothing else to do.
}
