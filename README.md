# Aplify — autonomous B2B prospecting & controlled Gmail outreach

Aplify is a single-owner Next.js + TypeScript application that discovers legitimate businesses from public sources, stages their public contact emails, verifies those emails, stores qualified prospects in Turso/libSQL or local SQLite, generates AI-assisted outreach with a safe fallback, and sends through Gmail SMTP App Passwords under conservative limits.

The system is designed around durable jobs rather than long-running serverless requests. Discovery, enrichment, verification, campaign preparation, sending, Gmail sync, deliverability checks and cleanup are persisted in the `jobs` table, claimed with leases, checkpointed, retried with backoff, and idempotent by cycle/day/business/email keys.

> Important: Aplify does not fabricate businesses or email addresses. It also does not treat syntax/MX success alone as proof that a mailbox exists. If SMTP verification is blocked and no external verification provider is configured, addresses remain staging/rejected records rather than qualified prospects.

## What is included

- **Worldwide discovery catalogue:** 39 countries across Africa, Europe, North America, South America, Asia and Oceania, with configurable regions, country codes, industries and qualification mode.
- **Legitimate public sources:** OpenStreetMap/Overpass, locally cached Overture parquet slices, public business listings/websites already captured by those sources, and robots-aware same-site contact/about-page research. Search-engine scraping and email guessing are intentionally not used.
- **Email pipeline:** normalization, junk/role/disposable filtering, source URL retention, DNS/MX checks, optional SMTP RCPT/catch-all probing, optional generic HTTP verification provider, explicit statuses, provider metadata, timestamps and cached expiry.
- **Prospect database:** V5 schema with qualification score, verification metadata/expiry, campaign assignment, outreach lifecycle, reply classification, opt-out/bounce fields, source fields, notes, timestamps, indexes and duplicate constraints.
- **Autonomous cycles:** idempotent UTC cycle buckets (default every 12 hours), a bounded operating window (default 150 minutes), persisted scheduler cycles, heartbeats, last-success/failure tracking and failure notifications.
- **Campaigns:** existing AI campaign generator and safe template fallback, now using verified prospect facts, global country catalogue, goals/constraints, reusable notes and campaign-level qualification mode.
- **Controlled Gmail sending:** daily/hourly limits, delay, duplicate-send ledger, suppression, bounce/reply handling, deliverability guard, campaign pause and global automation stop.
- **Reply handling:** Gmail IMAP sync links replies to prospect/campaign, classifies intent, marks prospects replied, pauses follow-up state, suppresses opt-outs immediately and creates meaningful notifications. No automatic AI reply is sent.
- **Dashboard:** monitoring and controls for discovery, verification, prospects, scheduler/cycles, notifications, deliverability, campaigns, Gmail, outreach history, job health and manual job triggers.
- **Notifications:** durable in-app notifications plus optional webhook for qualified replies, deliverability pauses, critical failures, repeated schedule failures, Gmail auth issues and the real 1,000-prospect milestone.

## Quick start

```bash
npm install
cp .env.example .env.local
# Edit .env.local with Turso credentials and APP_BASE_URL if needed.
npm run dev
```

Open `http://localhost:3000/admin`. If `ADMIN_PASSWORD` is set, use it; otherwise complete `/admin/setup`.

Useful commands:

```bash
npm run typecheck
npm run lint
npm run test
npm run build
npm run test:acceptance

npm run worker                 # long-running durable worker
npm run worker:install         # Windows: start it now and at each sign-in
npm run inspect:pipeline       # read-only remote/local pipeline counts
npm run check:dashboard        # run dashboard aggregation against configured DB
npm run seed:verify -- --limit=25 --minutes=4 --concurrency=2
npm run screen:prospects -- --limit=20 --delay-ms=6500
npm run provider:check -- person@example.com
npm run diagnose:email -- person@example.com
```

`npm run seed:verify` does **not** create prospects. It processes already-discovered rows in `email_verification_queue` through the normal verification pipeline.

## Environment variables

### Required for hosted Turso

```bash
TURSO_DATABASE_URL=libsql://...
TURSO_AUTH_TOKEN=...
```

Leave both blank to use local SQLite at `data/aplify.db`.

### Owner/session secrets

`ADMIN_PASSWORD` is optional if `/admin/setup` is used. For Vercel or multi-instance deployments, set explicit secrets:

```bash
ADMIN_PASSWORD=...
ADMIN_SESSION_SECRET=...
UNSUBSCRIBE_SECRET=...
TOKEN_ENCRYPTION_KEY=...
CRON_SECRET=...
APP_BASE_URL=https://your-domain.example
```

Missing local secrets are generated under `.aplify/secrets.json`; that file is gitignored.

### Gmail

No Google Cloud OAuth client is required. Connect Gmail in **Admin → Gmail** using the Gmail address and a 16-character App Password. The password is encrypted at rest with AES-256-GCM.

### Verification

Built-in verification is the default and needs no paid API key:

```bash
VERIFICATION_SMTP_ENABLED=true
VERIFICATION_SMTP_TIMEOUT_MS=8000
SMTP_VERIFY_PORT=25
SMTP_HELO_DOMAIN=mail.your-domain.example
SMTP_PROBE_FROM=verify@your-domain.example
```

Outbound port 25 is commonly blocked by residential networks and many serverless/hosting providers. If Stage 1 syntax and DNS/MX checks pass but SMTP cannot prove the inbox, Aplify saves the sourced address as `unconfirmed` and allows it into the conservative outreach queue. A clear invalid result still blocks sending. Configure a provider or a host/network with outbound SMTP access to confirm more inboxes:

```bash
EMAIL_VERIFICATION_PROVIDER=generic_http
EMAIL_VERIFICATION_PROVIDER_API_URL=https://provider.example/v1/verify
EMAIL_VERIFICATION_PROVIDER_API_KEY=...
EMAIL_VERIFICATION_PROVIDER_TIMEOUT_MS=10000

# Optional generic adapter controls:
EMAIL_VERIFICATION_PROVIDER_METHOD=POST          # or GET
EMAIL_VERIFICATION_PROVIDER_EMAIL_PARAM=email
EMAIL_VERIFICATION_PROVIDER_KEY_QUERY_PARAM=     # e.g. api_key for GET providers
EMAIL_VERIFICATION_PROVIDER_STATUS_PATH=status   # e.g. data.deliverability
```

The generic adapter sends `{"email":"..."}` for POST by default, or query/path parameters for GET. It maps common status values to `valid`, `invalid`, `risky`, `catch_all`, `unknown` and `provider_error`. EasyEmailAPI responses are normalized explicitly; when its free plan returns `inbox_check_enabled: false`, syntax/MX-valid sourced addresses are stored as `unconfirmed` and enter conservative outreach. `valid` is reserved for provider-confirmed inboxes or a received reply. Hard bounces and opt-outs remain blocked.

To screen an already-discovered queue backlog while preserving provider outcomes in the `leads` table:

```bash
npm run screen:prospects -- --limit=20 --delay-ms=6500
```

Provider-invalid rows remain screened for review. Source-backed rows that pass syntax and DNS/MX but have no inbox proof are active with `email_status='unconfirmed'` and are eligible for outreach. The worker's verification job uses this screening path automatically when `EMAIL_VERIFICATION_PROVIDER` is non-`builtin`.

Aplify does not silently select or sign up for a paid provider. Review the provider's price, terms, data-retention policy and GDPR/regional-law obligations before enabling it.

### Discovery and notifications

```bash
APLIFY_OVERPASS_MIRRORS=https://overpass-api.de/api/interpreter,...
OVERTURE_DATA_DIR=data
NOTIFICATION_WEBHOOK_URL=https://your-webhook.example/hook
DKIM_SELECTORS=google
SENDER_DOMAIN=your-domain.example   # optional; normally inferred from Gmail address
```

AI settings can be saved in the dashboard or supplied with `AI_PROVIDER`, `GEMINI_API_KEY`, `GEMINI_MODEL`, etc. Without an AI key, the existing safe template fallback is used.

## How automation works

### 1. Discovery

Scheduled discovery uses the configured regions/country codes/industries and the built-in place/trade catalogue. OSM/Overpass is queried in bounded tiles and budgets. Local Overture parquet files are used when present. Discovery stores source identity, category, location, source URL/license, website evidence and any source email in staging. Emails are never inserted directly into `leads`.

In `no_website` mode (the safe legacy default), businesses with reachable official websites are excluded from the no-website campaign. In `any_legitimate` mode, businesses with websites may be researched by the contact-page enricher and can qualify if their public email is verified.

### 2. Contact-page research

For source-provided official websites only, the enricher:

1. fetches `/robots.txt`;
2. stops when robots or a network error makes crawling unsafe;
3. fetches the homepage and same-site contact/about/imprint pages;
4. limits page count, bytes and time;
5. extracts `mailto:` and visible public emails;
6. normalizes and filters junk/example/role addresses;
7. stores the exact source page URL.

It never searches Google, scrapes search results, guesses addresses or follows third-party links.

### 3. Verification and qualification

The explicit lead/email statuses are:

- `valid`
- `invalid`
- `risky`
- `catch_all`
- `unknown`
- `pending`
- `provider_error`

Built-in verification performs syntax/junk checks, DNS/MX, an independent MX recheck and an SMTP RCPT probe with a random catch-all test. A `valid` lead requires a trustworthy pass and the campaign's website/qualification rules. `risky`, `catch_all`, `unknown`, `pending` and `provider_error` are not treated as safe sending statuses.

Results carry provider, outcome, checked timestamp and expiry. Fresh valid records are not rechecked until `verification_expiry_days` expires; stale leads are re-verified in batches and again immediately before sending.

### 4. Durable cycle

`ensureAutomationCycle(source, now)` creates one `automation_cycle` job per UTC bucket:

- bucket size: `automation_cycle_hours`, default 12;
- operating window: `automation_window_minutes`, default 150;
- dedupe key: `cycle:YYYY-MM-DDTHH`;
- child dedupe keys: `cycle:<key>:<job-type>`.

The cycle fans out bounded children for discovery, website qualification, contact enrichment, verification, stale re-verification, deliverability, Gmail sync, campaign generation, sending and cleanup. If children remain active, the cycle checkpoints and reschedules itself. The standalone worker continuously polls the queue; Vercel cron and external schedulers only enqueue/trigger bounded passes.

### 5. Campaign generation and sending

Campaign generation selects only fresh `valid` leads that satisfy the campaign qualification mode, target filters, suppression list, duplicate ledger and outreach history. AI prompts receive aggregate/count facts and actual prospect fields such as business name, category, city/country and website status—not invented observations. The fallback template remains available.

Sending enforces:

- global automation pause;
- discovery/sending toggles;
- deliverability guard;
- daily and hourly limits;
- minimum delay;
- campaign active status;
- suppression and duplicate checks;
- pre-send freshness verification;
- Gmail authentication/error handling.

The current database has `UNIQUE(email)` and `UNIQUE(business_key)` on both `outreach_messages` and `outreach_history`. This is a strong one-initial-email-per-prospect guarantee. The `max_emails_per_prospect` setting is validated and checked, but true multi-message follow-up sequences require a future schema change to allow multiple ledger rows per prospect. Replies and opt-outs already pause/stop further contact state.

For a newly connected Gmail account, apply the conservative warm-up profile with:

```bash
npm run safe:sending            # 5/day, 1/hour, 30s delay, guard on; leaves toggle unchanged
npm run safe:sending -- --disable
```

### 6. Gmail sync, replies and bounces

Gmail SMTP sends through the connected account and stores Gmail message/thread/RFC IDs, prospect ID, campaign ID, timestamp, outcome and outreach status. IMAP sync scans replies and DSN bounces, links them by message/recipient, classifies replies, stores a short excerpt, marks the lead replied, updates bounce state and suppresses opt-outs. Sent Gmail messages are never deleted by cleanup.

### 7. Deliverability

The deliverability module checks public SPF, DKIM and DMARC DNS records, records the sender domain and risk summary, combines auth status with recent bounce rate, and can pause automation plus create a notification when risk is high. It does not attempt spam-filter evasion and does not guarantee inbox placement.

## Scheduling and deployment

### Committed Vercel cron

`vercel.json` contains one conservative daily schedule:

```json
{
  "crons": [{ "path": "/api/cron/daily", "schedule": "0 6 * * *" }]
}
```

Set `CRON_SECRET` in Vercel. Vercel sends it as `Authorization: Bearer <CRON_SECRET>`, and `/api/cron/daily` validates it. The route enqueues the current idempotent cycle and runs a bounded worker pass before returning. The worker checkpoints jobs so later invocations can continue the backlog.

Vercel plan limits and cron frequency change over time, so check the current Vercel Cron/Schedules limits. The committed daily schedule is intentionally conservative. For the full 12-hour cycle and faster queue draining, use one of:

1. **Standalone worker on an always-on machine/VM/container:** `npm run worker`. It enqueues the current cycle itself and drains jobs. On Windows, `npm run worker:install` registers and starts a current-user Task Scheduler job at sign-in, with automatic restart. Keep that machine on and connected to the database.
2. **External scheduler:** call `/api/cron/daily` every 12 hours and `/api/cron/worker` every 5–15 minutes with `Authorization: Bearer $CRON_SECRET` or `X-Cron-Secret`.
3. **Vercel Pro/modern Schedules:** increase `/api/cron/daily` frequency and add frequent `/api/cron/worker` invocations if the plan and function duration limits permit.

A daily Vercel ping alone may not drain a large verification/sending backlog quickly. Each invocation now processes up to 50 jobs or 45 seconds; use the continuous `npm run worker` process on an always-on machine or frequent `/api/cron/worker` calls for prompt processing.

### Deploy checklist

1. Push the repository and import it into Vercel.
2. Add `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `ADMIN_PASSWORD` or run setup, `CRON_SECRET`, `APP_BASE_URL`, and optional AI/provider/webhook variables.
3. Deploy. The V5 migration is additive and runs on first database access.
4. Open `/admin`, connect Gmail with an App Password, and confirm the dashboard loads.
5. Check **System health** for scheduler state and run a deliverability check.
6. Start `npm run worker` somewhere always-on, or configure external `/api/cron/worker` pings.
7. Run a small verification batch before enabling larger sending volume.

## Dashboard controls

The dashboard provides:

- real prospect target progress;
- discovery/staging/verification/lead/outreach counts;
- email and outreach status breakdowns;
- scheduler next-run, cycle window, last success/failure and cycle history;
- notifications and mark-all-read;
- SPF/DKIM/DMARC and sender-risk status;
- discovery and sending toggles;
- qualification mode, score threshold, target, verification expiry;
- regions, country codes and industries;
- cycle hours/window, daily/hourly limits, delay and max-per-prospect setting;
- manual cycle, discovery, enrichment, verification, re-verification, deliverability, campaign, send and sync actions.

## Real seeding status and limitations

The repository contains real discovery data from prior OSM/Overture runs, but the number of **qualified** prospects is only the number of unique leads with trustworthy verification. Do not infer the 1,000 target from raw businesses or queued emails.

In the current local Windows environment, outbound SMTP port 25 to Gmail MX hosts times out. Consequently, built-in verification returns `unknown` and rejects those addresses from the high-confidence pool. That is the safety system working as designed: it does not promote unverified emails. To reach 1,000 qualified records, either:

- run the worker/seed script from a network/host with outbound port 25 allowed and good IP reputation, or
- configure a supported external verification provider with its own API key and cost terms.

Useful read-only/seed commands:

```bash
npm run inspect:pipeline
npm run check:dashboard
npm run seed:verify -- --limit=25 --minutes=4 --concurrency=2
```

## Legal and ethical use

Aplify is intended for legitimate B2B outreach to publicly listed business contact addresses. The owner remains responsible for compliance with applicable laws, including consent/legitimate-interest rules, sender identification, opt-out handling, data minimization, retention/deletion requests and source terms. Do not use it for indiscriminate consumer email harvesting, personal-address scraping, deceptive identity, spam-filter evasion or messages prohibited by Gmail policies or local law.

## Verification

The required checks are:

```bash
npm run typecheck
npm run lint
npm run test
npm run build
npm run test:acceptance
```

The regression suite uses an isolated temporary SQLite database and never touches the configured remote Turso database.
