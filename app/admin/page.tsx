import { query } from "@/lib/db";
import { connection } from "next/server";

export const instant = false;

type CountRow = { n: number };
type Lead = { id: string; name: string; category: string | null; city: string | null; country: string | null; email: string | null; website: string | null; email_validation: string | null; website_checked_at: string | null };

export default async function AdminPage() {
  await connection();
  const [total, pending, emailCount, websiteFound, leads] = await Promise.all([
    query<CountRow>("SELECT COUNT(*) AS n FROM businesses"),
    query<CountRow>("SELECT COUNT(*) AS n FROM businesses WHERE email IS NOT NULL AND email_validation = 'pending'"),
    query<CountRow>("SELECT COUNT(*) AS n FROM businesses WHERE email IS NOT NULL"),
    query<CountRow>("SELECT COUNT(*) AS n FROM businesses WHERE website IS NOT NULL AND trim(website) <> ''"),
    query<Lead>("SELECT id,name,category,city,country,email,website,email_validation,website_checked_at FROM businesses ORDER BY updated_at DESC LIMIT 50"),
  ]);
  const stats = [
    ["Businesses", total[0]?.n ?? 0],
    ["Emails awaiting verification", pending[0]?.n ?? 0],
    ["Source emails", emailCount[0]?.n ?? 0],
    ["Source website fields", websiteFound[0]?.n ?? 0],
  ] as const;

  return <main className="mx-auto min-h-screen max-w-6xl px-5 py-10 text-slate-900">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div><p className="text-xs font-semibold uppercase tracking-[.18em] text-indigo-700">Private workspace</p><h1 className="mt-2 text-3xl font-bold">Aplify Prospecting</h1><p className="mt-2 text-sm text-slate-600">Source records are collected first. Verification is not run during startup or import.</p></div>
      <form action="/api/admin/logout" method="post"><button className="rounded-lg border border-slate-300 px-4 py-2 text-sm">Sign out</button></form>
    </header>
    <section aria-label="Overview" className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{stats.map(([label,value]) => <article key={label} className="rounded-xl border border-slate-200 bg-white p-4"><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-2xl font-semibold">{Number(value).toLocaleString()}</p></article>)}</section>
    <nav className="mt-8 flex flex-wrap gap-2" aria-label="Workspace sections">{["Overview","Leads","Verification","Campaigns","Gmail Settings","Email Templates","Outreach History","System Health"].map((label) => <a key={label} href={`#${label.toLowerCase().replaceAll(" ", "-")}`} className="rounded-full border border-slate-200 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50">{label}</a>)}</nav>
    <section id="leads" className="mt-8 overflow-hidden rounded-xl border border-slate-200 bg-white">
      <div className="border-b border-slate-200 px-4 py-4"><h2 className="font-semibold">Recent source records</h2><p className="mt-1 text-xs text-slate-500">A blank website field is unverified; it does not qualify a lead as website-free.</p></div>
      <div className="overflow-x-auto"><table className="w-full min-w-[760px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500"><tr>{["Business","Industry","Location","Email","Website","State"].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr></thead><tbody className="divide-y divide-slate-100">{leads.map((lead) => <tr key={lead.id}><td className="px-4 py-3 font-medium">{lead.name}</td><td className="px-4 py-3">{lead.category ?? "—"}</td><td className="px-4 py-3">{[lead.city,lead.country].filter(Boolean).join(", ") || "—"}</td><td className="px-4 py-3">{lead.email ?? "—"}</td><td className="px-4 py-3">{lead.website ?? "Not checked"}</td><td className="px-4 py-3">{lead.email ? lead.email_validation ?? "Pending" : "No source email"}</td></tr>)}</tbody></table>{leads.length === 0 ? <p className="px-4 py-10 text-center text-sm text-slate-500">No businesses yet. Import records from the admin shell with <code>npm run seed:overture</code>.</p> : null}</div>
    </section>
    <section id="verification" className="mt-8 rounded-xl border border-slate-200 bg-white p-5"><h2 className="font-semibold">Verification</h2><p className="mt-2 text-sm leading-6 text-slate-600">Email verification and website research need an explicit background job before they can affect outreach eligibility. Source imports currently remain pending.</p></section>
    <section id="campaigns" className="mt-3 rounded-xl border border-slate-200 bg-white p-5"><h2 className="font-semibold">Campaigns and Gmail</h2><p className="mt-2 text-sm leading-6 text-slate-600">Campaign sending is not configured in this build. No email will be sent automatically.</p></section>
  </main>;
}
