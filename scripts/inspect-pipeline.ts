import { loadEnvFile } from "node:process";
import { createClient } from "@libsql/client/web";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

const client = createClient({
  url: process.env.TURSO_DATABASE_URL ?? "",
  authToken: process.env.TURSO_AUTH_TOKEN,
});

async function one(sql: string): Promise<Record<string, unknown>> {
  const result = await client.execute(sql);
  return (result.rows[0] ?? {}) as Record<string, unknown>;
}

async function groups(sql: string): Promise<Array<Record<string, unknown>>> {
  const result = await client.execute(sql);
  return result.rows as unknown as Array<Record<string, unknown>>;
}

async function main(): Promise<void> {
  const schema = await one("SELECT value AS schema_version FROM settings WHERE key = 'schema_version'");
  const counts = await one(`
    SELECT
      (SELECT COUNT(*) FROM businesses) AS businesses,
      (SELECT COUNT(*) FROM businesses WHERE archived_at IS NULL) AS active_businesses,
      (SELECT COUNT(*) FROM businesses WHERE website_status = 'no_website') AS no_website,
      (SELECT COUNT(*) FROM businesses WHERE website_status = 'has_website') AS has_website,
      (SELECT COUNT(*) FROM businesses WHERE website_status = 'unverified') AS website_unverified,
      (SELECT COUNT(*) FROM email_verification_queue) AS queue,
      (SELECT COUNT(*) FROM leads) AS leads,
      (SELECT COUNT(*) FROM leads WHERE status = 'active' AND email_status = 'valid') AS valid_leads,
      (SELECT COUNT(*) FROM outreach_messages) AS messages,
      (SELECT COUNT(*) FROM outreach_history) AS history,
      (SELECT COUNT(*) FROM suppressions) AS suppressions,
      (SELECT COUNT(*) FROM jobs WHERE status IN ('pending','running','paused')) AS open_jobs
  `);
  const queueGroups = await groups("SELECT final_status, email_status, COUNT(*) AS n FROM email_verification_queue GROUP BY final_status, email_status ORDER BY n DESC");
  const leadGroups = await groups("SELECT status, email_status, outreach_status, COUNT(*) AS n FROM leads GROUP BY status, email_status, outreach_status ORDER BY n DESC");
  const jobGroups = await groups("SELECT type, status, COUNT(*) AS n FROM jobs GROUP BY type, status ORDER BY type, status");
  const settings = await groups(`
    SELECT key, value FROM settings
    WHERE key IN (
      'schema_version','discovery_enabled','sending_enabled','qualification_mode','prospect_target',
      'verification_expiry_days','automation_cycle_hours','automation_window_minutes',
      'daily_send_limit','hourly_send_limit','max_emails_per_prospect','worker_heartbeat_at',
      'last_cycle_key','last_cycle_status','last_schedule_success_at','last_schedule_failure_at',
      'consecutive_schedule_failures','sender_health_risk','sender_health_domain'
    )
    ORDER BY key
  `);
  const gmail = await groups("SELECT email, status, last_error, updated_at FROM gmail_accounts ORDER BY updated_at DESC LIMIT 1");
  const queueSample = await groups(`
    SELECT q.email, b.name AS business_name, b.city, b.country, q.attempts, q.stage1_status, q.stage2_status, q.next_attempt_at
    FROM email_verification_queue q LEFT JOIN businesses b ON b.id = q.business_id
    ORDER BY q.created_at ASC LIMIT 12
  `);
  const rejectionGroups = await groups(`
    SELECT reason, email_status, verification_provider, COUNT(*) AS n, MAX(created_at) AS latest
    FROM verification_rejections GROUP BY reason, email_status, verification_provider ORDER BY n DESC LIMIT 20
  `);

  console.log(JSON.stringify({ schema, counts, queueGroups, leadGroups, jobGroups, settings, gmail, queueSample, rejectionGroups }, null, 2));
}

void main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "Pipeline inspect failed");
    process.exitCode = 1;
  })
  .finally(() => client.close());
