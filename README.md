# Aplify V3 - private business prospecting workspace

Aplify is a single-owner, automated prospecting tool. It discovers local businesses with no official website, verifies contact emails in two stages, saves only verified qualified leads, generates conservative outreach campaigns, and sends them through a Gmail account using an SMTP App Password.

Everything except the owner login/setup pages, cron endpoints, and signed unsubscribe links requires the admin session. There are no public user accounts, search pages, or shared allowances.

## Pipeline

Each UTC day a persistent `daily_workflow` job fans out into ordered jobs stored in the `jobs` table:

1. **Discovery** - OpenStreetMap/Overpass plus locally cached Overture parquet files when present. Only source data (identity, category, location, source URL/license, website evidence) and unverified source emails are ingested. Source emails are staged in `email_verification_queue`.
2. **Website qualification** - checks whether a published URL is a real reachable business website. Reachable sites disqualify the business; absent, unreachable, parked, or social-profile-only pages qualify as `no_website`.
3. **Two-stage email verification** - only dual-stage passes become qualified leads:
   - **Stage 1**: syntax/normalization, role/junk/disposable/placeholder checks, DNS + MX lookup.
   - **Stage 2**: independent DNS + MX recheck and an SMTP RCPT probe with a randomized catch-all test.
   - `accepted` (non-catch-all) creates a high-confidence qualified lead snapshot in `leads`. Only after qualification confirms there is no official website is the business + email snapshot saved as a qualified lead.
   - Rejected, catch-all, uncertain, blocked, or failed addresses are removed from staging and the main businesses database; only a minimal rejection summary (business name and reason, never contact PII) remains for progress display.
   - Temporary DNS/SMTP failures retry with backoff up to the configured attempts. Unverified addresses never appear in `leads`.
   - **Verification caveat**: SMTP RCPT is a signal, not proof of delivery. No system can guarantee inbox placement or that an address is still monitored. Catch-all/uncertain addresses are deliberately kept out of the qualified pool.
4. **Campaign generation** - creates queued messages and permanent `outreach_history` records once per recipient and business. It skips suppressed addresses, already-contacted businesses/emails, expired or archived leads, and paused campaigns. Generation is blocked while automation is paused.
5. **Gmail send** - sends over Gmail SMTP using your Gmail address and App Password, respecting the daily limit, campaign limit, pacing delay, and hold state. Transient failures retry; permanent failures suppress the address.
6. **Gmail sync and safety** - optional IMAP sync using the same App Password reads recent inbox mail to detect replies and hard bounces, suppresses bounces/unsubscribes, and auto-pauses automation when the bounce rate exceeds the threshold over the minimum sample. If IMAP is disabled or unavailable, sync reports skipped and SMTP sending still works.
7. **Retention cleanup** - runs on the 20-day retention window (configurable 1-90 days): deletes expired/old leads, staging rows, and message bodies; archives old businesses and scrubs their phone/address; prunes old job/cron logs. Permanent suppressions and outreach history are never deleted.

Cron endpoints do not perform lengthy work inline. They enqueue/resume persistent jobs and schedule a bounded worker pass with `after()`. Repeated cron pings are idempotent: dedupe keys such as `daily:2026-01-02:workflow` return the existing job unchanged and never restart completed work or duplicate emails. The worker uses leases, retries transient failures with exponential backoff, records checkpoints/progress, and resumes pending work after restarts.

## Quick start

```sh
npm install
# Optional: copy .env.example to .env.local and edit values.
# The app can start with minimal configuration and shows missing credentials in the dashboard.
npm run dev          # development server (usually http://localhost:3000)
```

Open `http://localhost:3000/admin`.

- If `ADMIN_PASSWORD` is set in `.env.local` (or the environment), sign in with that password.
- If no password is configured, `/admin` redirects to the one-time private setup wizard at `/admin/setup`. Create a password there (stored as a scrypt hash). The setup endpoint refuses changes once configured.

Missing application secrets (`ADMIN_SESSION_SECRET`, `UNSUBSCRIBE_SECRET`, `TOKEN_ENCRYPTION_KEY`, `CRON_SECRET`) are generated automatically on first run and saved to `.aplify/secrets.json`. The file is gitignored and never exposed to the browser. On hosted or read-only filesystems, set these values explicitly in the environment. Use `APLIFY_SECRETS_FILE` to choose a different local path.

Database options:

- **Local SQLite (default)**: leave `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN` blank; data lives in `data/aplify.db`.
- **Turso/libSQL**: set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. The HTTP client is used, so no native build is required.

The schema is versioned (`schema_version = 3`). On connection Aplify creates V3 tables. Obsolete legacy tables are dropped and incompatible old V2 tables are rebuilt; old V1/V2 datasets are never imported as qualified leads. To completely purge existing local and remote data and start clean:

```sh
npm run db:reset        # local SQLite only (data/aplify.db)
npm run db:reset -- --remote   # Turso only (requires TURSO_* in .env.local)
npm run db:reset -- --all      # both local and Turso
# equivalent shortcut
npm run db:reset:all
```

`db:reset -- --all` reads `.env.local` and prints record counts afterward. Only run it when you intend to erase all leads, campaigns, suppressions, and outreach history.

### Connect Gmail (SMTP App Password, no OAuth)

1. Turn on **2-Step Verification** for your Google Account.
2. Open `https://myaccount.google.com/apppasswords`, create an App Password named **Aplify**, and copy the 16-character code.
3. Start Aplify, sign in at `/admin`, open **Gmail Settings**.
4. Enter your Gmail address, paste the App Password (spaces are accepted), and choose port **465 (TLS)** or **587 (STARTTLS)**.
5. Click **Save credentials**. Aplify verifies SMTP connectivity before saving; the App Password is encrypted with AES-256-GCM using `TOKEN_ENCRYPTION_KEY` and is never returned to the browser or written to logs.
6. Use **Test connection** (with entered values or the saved account), **Send test email**, and **Disconnect** as needed.
7. Optional: enable **IMAP** in Gmail settings so Aplify can read replies/bounce notifications for automatic suppression. SMTP sending works without IMAP.

If credentials are missing or invalid, the dashboard shows the error and sending stays disabled instead of crashing the app.

### Import discovery data (optional seed)

Discovery runs automatically via the worker. Seed scripts are optional for preloading source businesses and staged unverified emails. They never verify emails, qualify websites, generate campaigns, or send. They do **not** load `.env.local`; they default to the local database at `data/aplify.db`.

```sh
# OpenStreetMap PBF extract
npm run seed -- --file=path/to/extract.osm.pbf --city=Lagos --target=5000

# Locally cached Overture parquet files (default directory: ./data)
npm run seed:overture -- --target=20000
```

Seeds do not guarantee an email exists for every business, and source website absence is stored as `no_website` evidence from the source record (not an active website probe). Unverified seed emails wait in staging until website qualification and two-stage verification pass.

## Running automation persistently

```sh
npm run build        # production build
npm run start        # production web server
npm run worker       # standalone background worker
```

The standalone worker (`npm run worker`) polls the shared database queue and automatically enqueues one idempotent daily workflow per UTC day when it starts or rolls over the day. It does not require an external cron ping while it stays alive. The worker performs discovery, website qualification, two-stage verification, campaign generation, Gmail sending/sync, and cleanup; none of this expensive work runs at startup, dev, or build time.

For unattended daily runs, the web app and worker need to keep running:

- **Local machine**: keep the web app and `npm run worker` running while the computer is awake; a sleeping or powered-off machine cannot run jobs.
- **24/7 hosting**: deploy the app to an always-on server (VPS/container/always-on Node host) and run `npm run worker` alongside it, using local SQLite on a persistent disk or shared Turso.
- **External scheduler alternative**: if you cannot keep a worker process alive, schedule the cron endpoints from an external scheduler (with the web app always available). This needs both a daily workflow ping and frequent worker pings.

Cron endpoints accept `Authorization: Bearer <CRON_SECRET>` or `X-Cron-Secret: <CRON_SECRET>`:

- `GET`/`POST /api/cron/daily` - idempotently enqueues today's `daily_workflow` and schedules a bounded worker pass after responding.
- `GET`/`POST /api/cron/worker` - schedules a bounded worker pass after responding.

Example external crontab (if not running the standalone worker continuously):

```cron
5 0 * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://your-app.example/api/cron/daily
*/5 * * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://your-app.example/api/cron/worker
```

Cron pings are safe to repeat; job dedupe and unique recipient/business constraints prevent duplicate outreach. If `CRON_SECRET` is missing, it is auto-generated locally (available in `.aplify/secrets.json`) or must be set in hosted environments.

## Dashboard

Sign in at `/admin` and use the sections:

- **Overview** - qualified verified leads, discovery/staging progress, verification progress, daily sending status, Gmail connection status, sent/remaining allowance, bounce/failure stats, automation health, worker heartbeat, last successful run, and recent rejection summaries without PII.
- **Leads** - qualified high-confidence leads with self-contained business/email/website snapshots and expiry.
- **Verification** - pending staging queue with Stage 1/Stage 2 results and retries; recent rejections are kept as minimal summaries without email/contact details.
- **Campaigns** - templates and campaigns (create/edit/toggle/delete with validation; cannot delete the last active template or a template used by a campaign; campaign daily limit or global default).
- **Gmail Settings** - Gmail address + App Password, Save credentials, Test connection, Send test email, Disconnect, advanced sending settings (daily limit, ramp-up, pacing delay, sender name, verification/discovery tuning, bounce thresholds, retention days).
- **Outreach History** - permanent per-email/per-business contact history, replies, bounces, failures, and suppressions. Manual/complaint/unsubscribe suppressions can be added; none can be removed.
- **System Health** - jobs, cron runs, worker heartbeat, cleanup/retention status. Trigger jobs, retry failed jobs, or run a worker pass; actions are deduped and validated server-side.

Manual **Pause** stops campaign generation and Gmail sending only. Discovery, website qualification, verification, and cleanup continue. Automatic holds trigger on Gmail auth/restriction failures and on a bounce rate above `bounce_pause_threshold` once the 30-day sent sample reaches `bounce_min_sample`. **Resume** clears the hold.

### Sending limits and safety

- Daily limit defaults to **15** emails/day (UTC day), configurable up to **50** maximum (`daily_send_limit` <= `max_daily_send_limit`).
- Optional ramp-up (`send_ramp_enabled`) starts at `ramp_current_limit` and adds 5 after 7 healthy days (with at least 5 sent and bounce rate under threshold), capped by the configured daily limit.
- Sent records count toward the daily limit even after they are unsubscribed, replied to, or bounce (`outreach_history.sent_at IS NOT NULL`).
- Recipients and businesses are permanently deduplicated through `outreach_history` and `outreach_messages` unique constraints; suppressions block opted-out/manual/complaint/bounced addresses forever.
- SMTP provider rate-limit/restriction failures pause automation; auth failures pause sending; temporary failures retry with backoff; recipient rejections record a bounce and permanent suppression; permanent failures suppress the recipient.
- Stale `sending` messages are checked conservatively against Gmail Sent Mail before requeueing so an interrupted send is not duplicated. If delivery cannot be confirmed, the message is failed permanently without retry.
- Every message includes a signed unsubscribe link (`/api/unsubscribe?token=...`, RFC 8058 one-click POST supported) and `List-Unsubscribe` headers. Opt-outs create permanent `unsubscribe` suppressions, update history, skip queued messages, delete active leads, and reject pending queue entries. Unsubscribe suppressions never expire and are never downgraded by softer suppression reasons.
- Replies explicitly asking to unsubscribe/opt out are also suppressed as `unsubscribe`.

### Retention

Default retention is 20 days (`retention_days`, 1-90). Cleanup runs as a daily job and does not run at process startup. It removes old temporary/contact data but keeps minimal permanent suppression and outreach history needed for duplicate prevention and legal opt-out compliance.

## Security notes

- Keep `.env.local` and `.aplify/` out of source control and restrict access to the database.
- `ADMIN_COOKIE` is an HMAC-signed, HttpOnly, SameSite=Lax expiry token; in production it is `Secure`.
- All admin actions validate types, ranges, and constraints server-side. Unknown actions, invalid emails, and disallowed suppression reasons are rejected.
- Public routes are limited to `/admin/login`, `/admin/setup`, `/api/admin/login`, `/api/admin/setup`, `/api/admin/status`, `/api/cron/*`, and `/api/unsubscribe`. Every other page and API requires the admin session.
- Gmail App Passwords are encrypted at rest with AES-256-GCM using `TOKEN_ENCRYPTION_KEY`; plaintext credentials never reach the browser or logs. No Google OAuth tokens or client secrets are used.
- Do not point tests or scripts at a production Turso database accidentally. `npm run test` and `npm run test:acceptance` force isolated temporary local SQLite databases, temp secret files, and clear Turso variables.

## Checks

```sh
npm run typecheck
npm run lint
npm run test          # unit/integration regressions against an isolated temp SQLite DB
npm run build
npm run test:acceptance   # requires a completed build; starts an isolated production server
```

The regression suite covers crypto, auth/setup, unsubscribe tokens, cron auth, email validation, DNS/MX parsing, both verification stages and queue retries/rejections, website qualification, ingestion, campaign generation/dedupe/suppression, SMTP sending allowances and bounce safety, retention cleanup, job dedupe/leases/workflow fan-out, admin validation, Gmail SMTP helpers, dashboard aggregation, and legacy dataset reset.
