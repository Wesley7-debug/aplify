import { connection } from "next/server";
import { hasAdminPasswordConfigured } from "@/lib/auth";
import { ensureAppSecrets } from "@/lib/app-secrets";

export async function GET(): Promise<Response> {
  await connection();
  try {
    // Idempotently create any missing local signing/encryption secrets on
    // first run. Values are never sent to the browser.
    ensureAppSecrets();
    const configured = await hasAdminPasswordConfigured();
    return Response.json(
      { configured, setupRequired: !configured },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return Response.json(
      {
        configured: false,
        setupRequired: true,
        error: error instanceof Error ? error.message : "Could not check setup status.",
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
