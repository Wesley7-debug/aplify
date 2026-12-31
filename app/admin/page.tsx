import { connection } from "next/server";
import { AdminDashboard } from "@/components/admin/dashboard";
import { getDashboardData, type DashboardData } from "@/lib/workflow";

export const instant = false;

export default async function AdminPage() {
  await connection();
  let initialData: DashboardData | null = null;
  try {
    initialData = await getDashboardData();
  } catch (error) {
    console.error(
      "[admin] initial dashboard load failed:",
      error instanceof Error ? error.message : error,
    );
  }
  return <AdminDashboard initialData={initialData} />;
}
