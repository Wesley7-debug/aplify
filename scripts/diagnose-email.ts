import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

const email = process.argv[2] ?? "owner@gmail.com";

async function main(): Promise<void> {
  const { stage1Verify, stage2Verify } = await import("../lib/verification/stages");
  const stage1 = await stage1Verify(email);
  console.log("STAGE1", JSON.stringify(stage1, null, 2));
  const stage2 = await stage2Verify(email, { smtpTimeoutMs: 12_000 });
  console.log("STAGE2", JSON.stringify(stage2, null, 2));
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
