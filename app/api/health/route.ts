import { connection } from "next/server";
import { dbTarget, ensureDb, getAllSettings, nowIso, query } from "@/lib/db";
import { dayKey } from "@/lib/automation";

/** Lightweight owner-only health probe: database reachable + queue status. */
export async function GET(): Promise<Response> {
  await connection();
  try {
    await ensureDb();
    const [businesses, leads, queuePending, jobsPending, jobsRunning, events] = await Promise.all([
      query<{ n: number }>("SELECT COUNT(*) AS n FROM businesses WHERE archived_at IS NULL"),
      query<{ n: number }>("SELECT COUNT(*) AS n FROM leads WHERE expires_at > ?", [nowIso()]),
      query<{ n: number }>("SELECT COUNT(*) AS n FROM email_verification_queue WHERE final_status = 'pending'"),
      query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending'"),
      query<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'"),
      query<{ n: number }>("SELECT COUNT(*) AS n FROM job_events WHERE level = 'error'"),
    ]);
    const settings = await getAllSettings();
    const target = dbTarget();
    const heartbeat = settings.worker_heartbeat_at ?? null;
    const heartbeatAgeSeconds = heartbeat ? Math.round((Date.now() - Date.parse(heartbeat)) / 1000) : null;
    return Response.json(
      {
        ok: true,
        database: { kind: target.kind, label: target.label },
        automationPaused: settings.automation_paused === "true",
        holdReason: settings.safety_hold_reason || null,
        day: dayKey(),
        worker: {
          heartbeatAt: heartbeat,
          heartbeatAgeSeconds,
          heartbeatId: settings.worker_heartbeat_id || null,
        },
        counts: {
          businesses: Number(businesses[0]?.n ?? 0),
          activeLeads: Number(leads[0]?.n ?? 0),
          verificationPending: Number(queuePending[0]?.n ?? 0),
          jobsPending: Number(jobsPending[0]?.n ?? 0),
          jobsRunning: Number(jobsRunning[0]?.n ?? 0),
          errorEvents: Number(events[0]?.n ?? 0),
        },
        timestamp: nowIso(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (cause) {
    return Response.json(
      {
        ok: false,
        error: cause instanceof Error ? cause.message : "Database unavailable",
        timestamp: nowIso(),
      },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
