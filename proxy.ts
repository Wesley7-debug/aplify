import { NextResponse, type NextRequest } from "next/server";
import { ADMIN_COOKIE, verifySessionToken } from "@/lib/auth";

/**
 * All application data is private. Public routes are limited to:
 *  - the owner login + one-time setup screen and their setup/status endpoints,
 *  - cron endpoints (they verify their own generated CRON_SECRET),
 *  - the signed unsubscribe endpoint (token is the capability).
 */
function isPublicRoute(pathname: string): boolean {
  return (
    pathname === "/admin/login" ||
    pathname === "/admin/setup" ||
    pathname === "/api/admin/login" ||
    pathname === "/api/admin/setup" ||
    pathname === "/api/admin/status" ||
    pathname.startsWith("/api/cron/") ||
    pathname === "/api/unsubscribe"
  );
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublicRoute(pathname)) {
    return NextResponse.next();
  }

  const token = request.cookies.get(ADMIN_COOKIE)?.value;
  if (await verifySessionToken(token)) return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    return NextResponse.json(
      { error: { message: "Owner authentication required." } },
      { status: 401 },
    );
  }
  return NextResponse.redirect(new URL("/admin/login", request.url));
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
