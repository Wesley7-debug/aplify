import { nowIso, query, run } from "@/lib/db";

export type NotificationType =
  | "qualified_reply"
  | "deliverability_pause"
  | "critical_failure"
  | "milestone"
  | "gmail_auth"
  | "scheduled_failure"
  | "security"
  | "info";

export interface NotificationInput {
  type: NotificationType | string;
  title: string;
  message: string;
  level?: "info" | "warn" | "error";
  dedupeKey?: string | null;
  data?: Record<string, unknown> | null;
}

export interface NotificationRow {
  id: number;
  type: string;
  level: string;
  title: string;
  message: string;
  dedupe_key: string | null;
  data: string | null;
  read_at: string | null;
  created_at: string;
}

/**
 * Record a meaningful, de-duplicated notification for the dashboard and, when
 * explicitly configured, POST a compact JSON payload to a webhook. No external
 * service is assumed and notification failures never stop the pipeline.
 */
export async function notify(input: NotificationInput): Promise<{ created: boolean; id: number | null }> {
  const now = nowIso();
  const inserted = await run(
    `INSERT OR IGNORE INTO notifications (type, level, title, message, dedupe_key, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.type.slice(0, 80),
      input.level ?? "info",
      input.title.slice(0, 180),
      input.message.slice(0, 2000),
      input.dedupeKey ? input.dedupeKey.slice(0, 300) : null,
      input.data ? JSON.stringify(input.data).slice(0, 2000) : null,
      now,
    ],
  );
  if (inserted === 0) {
    const existing = input.dedupeKey
      ? await query<{ id: number }>("SELECT id FROM notifications WHERE dedupe_key = ? LIMIT 1", [input.dedupeKey])
      : [];
    return { created: false, id: existing[0]?.id ?? null };
  }
  const rows = await query<{ id: number }>(
    "SELECT id FROM notifications ORDER BY id DESC LIMIT 1",
  );
  const id = rows[0]?.id ?? null;

  const webhook = (process.env.NOTIFICATION_WEBHOOK_URL ?? "").trim();
  if (webhook && /^https?:\/\//i.test(webhook)) {
    try {
      await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: input.type,
          level: input.level ?? "info",
          title: input.title,
          message: input.message,
          data: input.data ?? null,
          createdAt: now,
        }),
        signal: AbortSignal.timeout(4_000),
      });
    } catch {
      // Notification delivery is best-effort; the database record remains.
    }
  }
  return { created: true, id };
}

export async function listNotifications(limit = 30): Promise<NotificationRow[]> {
  return query<NotificationRow>(
    "SELECT * FROM notifications ORDER BY created_at DESC, id DESC LIMIT ?",
    [Math.max(1, Math.min(limit, 100))],
  );
}

export async function markNotificationsRead(ids?: number[]): Promise<number> {
  const now = nowIso();
  if (ids && ids.length > 0) {
    return run(
      `UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`,
      [now, ...ids],
    );
  }
  return run("UPDATE notifications SET read_at = ? WHERE read_at IS NULL", [now]);
}

export async function unreadNotificationCount(): Promise<number> {
  const rows = await query<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL");
  return Number(rows[0]?.n ?? 0);
}
