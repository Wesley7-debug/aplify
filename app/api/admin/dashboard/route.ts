import { connection } from "next/server";
import { getDashboardData } from "@/lib/workflow";

export async function GET(): Promise<Response> {
  await connection();
  try {
    const data = await getDashboardData();
    return Response.json(
      { ok: true, data },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return Response.json(
      {
        ok: false,
        error: { message: error instanceof Error ? error.message : "Could not load dashboard data." },
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
