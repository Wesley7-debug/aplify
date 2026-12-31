import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env.local");
} catch {
  loadEnvFile(".env");
}

async function main(): Promise<void> {
  const { getDashboardData } = await import("../lib/workflow");
  const data = await getDashboardData();
  console.log(JSON.stringify({
    ok: true,
    prospects: data.prospects,
    scheduler: {
      cycleHours: data.scheduler.cycleHours,
      nextRunAt: data.scheduler.nextRunAt,
      lastCycleStatus: data.scheduler.lastCycleStatus,
      cycles: data.scheduler.cycles.length,
    },
    deliverability: data.deliverability,
    notifications: data.notifications.length,
    unreadNotifications: data.unreadNotifications,
    leads: data.leads.length,
    queue: data.queue.length,
    counts: data.counts,
  }, null, 2));
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
