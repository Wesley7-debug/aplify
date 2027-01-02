import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

const email = process.argv[2] ?? "test@example.com";

async function main(): Promise<void> {
  const { runExternalVerificationProvider } = await import("../lib/verification/provider");
  const result = await runExternalVerificationProvider(email);
  if (!result) {
    console.log(JSON.stringify({ configured: false, message: "External provider is disabled or builtin." }, null, 2));
    return;
  }
  console.log(JSON.stringify({
    configured: true,
    email,
    status: result.status,
    provider: result.provider,
    outcome: result.outcome,
    retryable: result.retryable,
    detail: result.detail,
  }, null, 2));
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
