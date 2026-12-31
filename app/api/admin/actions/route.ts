import { after } from "next/server";
import { ActionError, runAdminAction } from "@/lib/admin-actions";
import { processDueJobs } from "@/lib/worker";

export async function POST(request: Request): Promise<Response> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json(
      { ok: false, error: { message: "Request body must be JSON." } },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return Response.json(
      { ok: false, error: { message: "Request body must be a JSON object." } },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const body = payload as Record<string, unknown>;
  try {
    const { result, processQueue } = await runAdminAction(body.action, body);
    if (processQueue) {
      after(async () => {
        try {
          await processDueJobs({
            workerId: "admin-action",
            timeBudgetMs: 20_000,
            jobTimeBudgetMs: 20_000,
            maxJobs: 3,
          });
        } catch (error) {
          console.error("[admin/actions] worker pass failed:", error instanceof Error ? error.message : error);
        }
      });
    }
    return Response.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    const status = error instanceof ActionError ? error.status : 500;
    return Response.json(
      {
        ok: false,
        error: { message: error instanceof Error ? error.message : "Action failed." },
      },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
}
