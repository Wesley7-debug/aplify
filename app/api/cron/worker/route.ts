import { after, connection } from "next/server";
import { authorizeCron } from "@/lib/cron-auth";
import { processDueJobs } from "@/lib/worker";

export const maxDuration = 60;

async function handle(request: Request): Promise<Response> {
  const auth = authorizeCron(request);
  if (!auth.ok) {
    return Response.json(
      { ok: false, error: { message: auth.message } },
      { status: auth.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  after(async () => {
    try {
      await processDueJobs({
        workerId: "cron-worker",
        timeBudgetMs: 45_000,
        jobTimeBudgetMs: 40_000,
        maxJobs: 8,
      });
    } catch (error) {
      console.error("[cron/worker] worker pass failed:", error instanceof Error ? error.message : error);
    }
  });

  return Response.json(
    {
      ok: true,
      accepted: true,
      message: "Bounded worker pass scheduled after this response. For always-on processing run `npm run worker`.",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET(request: Request): Promise<Response> {
  await connection();
  return handle(request);
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
