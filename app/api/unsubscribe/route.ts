import { connection } from "next/server";
import { applyUnsubscribe } from "@/lib/suppressions";
import { verifyUnsubscribeToken } from "@/lib/unsubscribe";

function htmlResponse(title: string, message: string, status: number): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title}</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f3f5fa; color: #16181d; margin: 0; }
  main { max-width: 34rem; margin: 12vh auto; background: #fff; border: 1px solid #e6eaf2; border-radius: 16px; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
  p { color: #5b6472; line-height: 1.6; margin: 0; font-size: 0.95rem; }
</style>
</head>
<body><main><h1>${title}</h1><p>${message}</p></main></body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function tokenFrom(request: Request): string {
  try {
    return new URL(request.url).searchParams.get("token") ?? "";
  } catch {
    return "";
  }
}

async function processUnsubscribe(request: Request): Promise<Response> {
  const token = tokenFrom(request);
  const payload = verifyUnsubscribeToken(token);
  if (!payload) {
    return htmlResponse(
      "Link not valid",
      "This unsubscribe link is invalid or incomplete. If you asked not to be contacted, reply to the email with \"unsubscribe\" and we will remove you permanently.",
      400,
    );
  }
  try {
    await applyUnsubscribe(payload.email, payload.businessKey, "unsubscribe_link");
  } catch (error) {
    console.error("[unsubscribe] failed:", error instanceof Error ? error.message : error);
    return htmlResponse(
      "Something went wrong",
      "We could not process the request just now. Please try the link again in a moment.",
      500,
    );
  }
  return htmlResponse(
    "You have been unsubscribed",
    "This address has been added to our permanent suppression list. You will not receive further outreach messages from us.",
    200,
  );
}

export async function GET(request: Request): Promise<Response> {
  await connection();
  return processUnsubscribe(request);
}

// Supports RFC 8058 one-click unsubscribe (`List-Unsubscribe-Post`).
export async function POST(request: Request): Promise<Response> {
  return processUnsubscribe(request);
}
