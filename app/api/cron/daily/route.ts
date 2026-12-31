import { after, connection } from "next/server";
import { authorizeCron } from "@/lib/cron-auth";
import { dayKey } from "@/lib/automation";
import { recordCronRun } from "@/lib/workflow";
import { ensureAutomationCycle, processDueJobs } from "@/lib/worker";

export const maxDuration = 60;

async function handle(request: Request): Promise<Response> {
  const auth = authorizeCron(request);
  if (!auth.ok) {
    return Response.json(
      { ok: false, error: { message: auth.message } },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const day = dayKey();
    const { job, created, cycleKey } = await ensureAutomationCycle("cron");
    await recordCronRun(day, "cron", created ? "enqueued" : "deduped", {
      jobId: job.id,
      jobType: job.type,
      jobStatus: job.status,
      cycleKey,
      created,
      triggeredAt: new Date().toISOString(),
    });

    // Long work is never done inline: only a bounded worker pass runs after
    // the response. A standalone `npm run worker` (or /api/cron/worker) drains
    // the persistent queue even if this invocation is cut short.
    after(async () => {
      try {
        await processDueJobs({
          workerId: "cron-daily",
          timeBudgetMs: 20_000,
          jobTimeBudgetMs: 20_000,
          maxJobs: 4,
        });
      } catch (error) {
        console.error("[cron/daily] worker pass failed:", error instanceof Error ? error.message : error);
      }
    });

    return Response.json(
      {
        ok: true,
        day,
        cycleKey,
        jobId: job.id,
        created,
        deduped: !created,
        status: job.status,
        message: created
          ? "Automation cycle enqueued. Background processing resumes automatically."
          : "This automation cycle already exists; returned the existing job.",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return Response.json(
      { ok: false, error: { message: error instanceof Error ? error.message : "Could not enqueue automation cycle." } },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function GET(request: Request): Promise<Response> {
  await connection();
  return handle(request);
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
