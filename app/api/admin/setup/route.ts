import { connection, NextResponse } from "next/server";
import {
  ADMIN_COOKIE,
  createSessionToken,
  hasAdminPasswordConfigured,
  sessionCookieOptions,
  setInitialAdminPassword,
} from "@/lib/auth";
import { ensureAppSecrets } from "@/lib/app-secrets";

export async function GET(): Promise<Response> {
  await connection();
  const configured = await hasAdminPasswordConfigured();
  return Response.json(
    { configured, setupRequired: !configured },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request): Promise<Response> {
  await connection();
  try {
    if (await hasAdminPasswordConfigured()) {
      return Response.json(
        { error: { message: "Admin is already configured. Sign in with the existing password." } },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    const body = (await request.json().catch(() => null)) as { password?: unknown } | null;
    const password = typeof body?.password === "string" ? body.password : "";
    ensureAppSecrets();
    await setInitialAdminPassword(password);
    const token = await createSessionToken();
    if (!token) {
      return Response.json(
        { error: { message: "Could not create an admin session." } },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
    const response = NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    response.cookies.set(ADMIN_COOKIE, token, sessionCookieOptions());
    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Setup failed.";
    const status = /already configured/i.test(message) ? 409 : 400;
    return Response.json(
      { error: { message } },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
}
