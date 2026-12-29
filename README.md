# Aplify private workspace

Aplify is configured as a single-owner business prospecting workspace. `/` and all API routes require the admin session. Only `/admin/login` and its login endpoint are public. The source ingestion path records Overture evidence and marks source emails pending; it does not verify websites or mailboxes while importing.

## Local setup

1. Set `ADMIN_PASSWORD` in `.env.local` to a long private password. `ADMIN_SESSION_SECRET` may be set separately for signing sessions.
2. Run `npm run db:reset` to drop old local tables and initialize the current schema. This command never resets Turso.
3. Run `npm run seed:overture -- --target=20000` to import up to 20,000 no-source-website records from the locally cached Overture parquet files for Nigeria, the United States, and the United Kingdom.
4. Run `npm run dev` and open `http://localhost:3000`.

The seed can return fewer than its target when the source does not contain enough qualifying records. It does not guarantee an email exists for each business. Source website absence is stored as `unverified`, not as verified website-free.

## Current implementation boundary

The owner login, private route boundary, local schema reset, source ingestion metadata, and pending verification state are implemented. Verification job controls, reliable email and website verification, encrypted Gmail OAuth, campaign authoring/scheduling, sending limits, unsubscribe enforcement, and delivery/reply tracking still need implementation and external credentials. The dashboard does not send email.

## Checks

```sh
npm run typecheck
npm run lint
npm run build
npm run test:acceptance
```
