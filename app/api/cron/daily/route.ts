import { connection } from "next/server";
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

    // Run the worker before returning. `after()` is best effort and can be
    // dropped when a serverless instance stops, leaving durable jobs pending
    // with no visible failure. The worker itself checkpoints every job.
    const worker = await processDueJobs({
      workerId: "cron-daily",
      timeBudgetMs: 45_000,
      jobTimeBudgetMs: 40_000,
      maxJobs: 50,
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
        worker,
        message: created
          ? "Automation cycle enqueued and a bounded worker pass completed."
          : "This automation cycle already exists; a bounded worker pass completed.",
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
