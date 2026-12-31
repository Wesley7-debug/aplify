"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  History,
  Home,
  Loader2,
  LogOut,
  Mail,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  Users,
} from "lucide-react";
import type { DashboardData } from "@/lib/workflow";
import type { JobRow } from "@/lib/worker";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Section =
  | "overview"
  | "leads"
  | "verification"
  | "campaigns"
  | "gmail"
  | "history"
  | "health";

const NAV: Array<{ id: Section; label: string; icon: typeof Home }> = [
  { id: "overview", label: "Overview", icon: Home },
  { id: "leads", label: "Leads", icon: Users },
  { id: "verification", label: "Verification", icon: ShieldCheck },
  { id: "campaigns", label: "Campaigns", icon: Send },
  { id: "gmail", label: "Gmail Settings", icon: Mail },
  { id: "history", label: "Outreach History", icon: History },
  { id: "health", label: "System Health", icon: Activity },
];

const SETTING_KEYS = [
  "daily_send_limit",
  "max_daily_send_limit",
  "send_ramp_enabled",
  "ramp_current_limit",
  "send_delay_ms",
  "verification_concurrency",
  "verification_smtp_enabled",
  "verification_smtp_timeout_ms",
  "verification_max_attempts",
  "discovery_max_records",
  "discovery_query_budget",
  "campaign_daily_queue_target",
  "bounce_pause_threshold",
  "bounce_min_sample",
  "retention_days",
  "sender_name",
] as const;

const JOB_ACTIONS: Array<{ type: string; label: string; help: string }> = [
  { type: "discovery", label: "Discover businesses", help: "OSM rotation (+ optional local Overture slice)" },
  { type: "website_qualification", label: "Qualify websites", help: "Check source websites before emails can qualify" },
  { type: "verification", label: "Verify emails", help: "Stage 1 DNS + Stage 2 SMTP mailbox signals" },
  { type: "campaign_generation", label: "Generate messages", help: "Turn qualified leads into scheduled messages" },
  { type: "gmail_send", label: "Send due now", help: "Conservative paced sending within today's limit" },
  { type: "gmail_sync", label: "Sync replies & bounces", help: "Read Gmail inbox for replies and DSN bounces" },
  { type: "cleanup", label: "Run 20-day cleanup", help: "Delete/archive expired data; keep suppressions" },
  { type: "daily_workflow", label: "Run full daily workflow", help: "Idempotent parent job for today's pipeline" },
];

const INPUT =
  "h-9 w-full rounded-lg border border-line-strong bg-surface px-2.5 text-sm text-ink outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100 disabled:opacity-60";
const TEXTAREA =
  "w-full rounded-lg border border-line-strong bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100 disabled:opacity-60";

interface Toast {
  kind: "ok" | "error";
  message: string;
}

interface TemplateForm {
  templateId: string;
  name: string;
  subject: string;
  bodyText: string;
}

interface CampaignForm {
  campaignId: string;
  name: string;
  description: string;
  templateId: string;
  dailyLimit: string;
  status: string;
}

function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function fmtRelative(value: string | null | undefined): string {
  if (!value) return "never";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return "—";
  const seconds = Math.round((Date.now() - time) / 1000);
  if (seconds < 0) return `in ${Math.abs(seconds)}s`;
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function evidenceText(value: string | null | undefined): string {
  if (!value) return "—";
  try {
    const parsed = JSON.parse(value) as { rule?: string; httpStatus?: number; url?: string; error?: string };
    const parts = [parsed.rule, parsed.httpStatus ? `HTTP ${parsed.httpStatus}` : null, parsed.url ?? null, parsed.error ?? null];
    return parts.filter(Boolean).join(" · ") || value;
  } catch {
    return value;
  }
}

function stageText(value: string | null | undefined): string {
  if (!value) return "—";
  try {
    const parsed = JSON.parse(value) as { passed?: boolean; reason?: string; checks?: Record<string, unknown> };
    if (parsed.passed) {
      const smtp = parsed.checks?.smtp as { outcome?: string } | undefined;
      return smtp?.outcome ? `passed (${smtp.outcome})` : "passed";
    }
    return parsed.reason ?? "failed";
  } catch {
    return value;
  }
}

function toneFor(status: string): string {
  const value = status.toLowerCase();
  if (["active", "sent", "qualified", "completed", "connected", "ok", "passed", "true"].includes(value)) {
    return "bg-positive-50 text-positive-700 border-positive-100";
  }
  if (["rejected", "failed", "failed_permanent", "bounced", "error", "paused", "false", "blocked"].includes(value)) {
    return "bg-danger-50 text-danger-700 border-danger-100";
  }
  if (["pending", "queued", "retry", "sending", "running", "unverified", "skipped", "replied"].includes(value)) {
    return "bg-caution-50 text-caution-700 border-caution-100";
  }
  if (["unsubscribed", "has_website"].includes(value)) {
    return "bg-surface-sunken text-ink-muted border-line";
  }
  return "bg-accent-50 text-accent-700 border-accent-200";
}

function Badge({ children, tone }: { children: React.ReactNode; tone?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium",
        tone ?? "bg-surface-sunken text-ink-muted border-line",
      )}
    >
      {children}
    </span>
  );
}

function Card({
  title,
  subtitle,
  action,
  children,
  className,
}: {
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("rounded-2xl border border-line bg-surface p-5 shadow-card", className)}>
      {title ? (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
            {subtitle ? <p className="mt-1 text-xs leading-relaxed text-ink-muted">{subtitle}</p> : null}
          </div>
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: string | number;
  hint?: string;
}) {
  return (
    <div className="rounded-xl border border-line bg-surface p-4 shadow-card">
      <p className="text-[11px] font-medium tracking-wide text-ink-muted uppercase">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-ink">{typeof value === "number" ? value.toLocaleString() : value}</p>
      {hint ? <p className="mt-1 text-[11px] text-ink-faint">{hint}</p> : null}
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-ink-soft">{label}</span>
      <div className="mt-1">{children}</div>
      {hint ? <span className="mt-1 block text-[11px] leading-relaxed text-ink-faint">{hint}</span> : null}
    </label>
  );
}

export function AdminDashboard({ initialData }: { initialData: DashboardData | null }) {
  const [section, setSection] = useState<Section>("overview");
  const [data, setData] = useState<DashboardData | null>(initialData);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [queueFilter, setQueueFilter] = useState<"pending" | "rejected">("pending");
  const [settingsEdits, setSettingsEdits] = useState<Record<string, string>>({});
  const [gmailForm, setGmailForm] = useState({ email: "", appPassword: "", port: "465" });
  const [templateForm, setTemplateForm] = useState<TemplateForm>({ templateId: "", name: "", subject: "", bodyText: "" });
  const [campaignForm, setCampaignForm] = useState<CampaignForm>({
    campaignId: "",
    name: "",
    description: "",
    templateId: "default",
    dailyLimit: "",
    status: "active",
  });
  const [suppressionForm, setSuppressionForm] = useState({ email: "", reason: "manual", note: "" });
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((next: Toast) => {
    setToast(next);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), next.kind === "error" ? 8000 : 4500);
  }, []);

  const fetchLatest = useCallback(
    async (): Promise<{ ok: true; data: DashboardData } | { ok: false; message: string }> => {
      try {
        const response = await fetch("/api/admin/dashboard", { cache: "no-store" });
        const payload = (await response.json().catch(() => null)) as
          | { ok?: boolean; data?: DashboardData; error?: { message?: string } }
          | null;
        if (!response.ok || !payload?.ok || !payload.data) {
          throw new Error(payload?.error?.message ?? `Could not load dashboard (HTTP ${response.status}).`);
        }
        return { ok: true, data: payload.data };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : "Could not load dashboard.",
        };
      }
    },
    [],
  );

  const refresh = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      const result = await fetchLatest();
      if (result.ok) {
        setLoadError(null);
        setData(result.data);
      } else {
        setLoadError(result.message);
        if (!silent) notify({ kind: "error", message: result.message });
      }
      if (!silent) setRefreshing(false);
    },
    [fetchLatest, notify],
  );

  useEffect(() => {
    let active = true;
    const load = async () => {
      const result = await fetchLatest();
      if (!active) return;
      if (result.ok) {
        setLoadError(null);
        setData(result.data);
      } else {
        setLoadError(result.message);
        if (!initialData) notify({ kind: "error", message: result.message });
      }
    };
    void load();
    const id = setInterval(() => void load(), 8000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [fetchLatest, initialData, notify]);

  const act = useCallback(
    async (action: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown> | null> => {
      setBusy(action);
      try {
        const response = await fetch("/api/admin/actions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, ...extra }),
        });
        const payload = (await response.json().catch(() => null)) as
          | (Record<string, unknown> & { ok?: boolean; error?: { message?: string } })
          | null;
        if (!response.ok || !payload?.ok) {
          throw new Error(payload?.error?.message ?? `Action failed (HTTP ${response.status}).`);
        }
        await refresh(true);
        if (action.startsWith("trigger_") || action === "retry_job" || action === "run_worker") {
          setTimeout(() => void refresh(true), 1800);
          setTimeout(() => void refresh(true), 4500);
        }
        return payload;
      } catch (error) {
        notify({ kind: "error", message: error instanceof Error ? error.message : "Action failed." });
        return null;
      } finally {
        setBusy(null);
      }
    },
    [notify, refresh],
  );

  const handleSaveSettings = async () => {
    const settings: Record<string, string> = {};
    for (const key of SETTING_KEYS) {
      settings[key] = settingsEdits[key] ?? data?.settings[key] ?? "";
    }
    const payload = await act("save_settings", { settings });
    if (payload) {
      setSettingsEdits({});
      notify({ kind: "ok", message: "Settings saved." });
    }
  };

  const handleSaveTemplate = async () => {
    const payload = await act("save_template", {
      template: {
        templateId: templateForm.templateId || undefined,
        name: templateForm.name,
        subject: templateForm.subject,
        bodyText: templateForm.bodyText,
      },
    });
    if (payload) {
      const saved = payload.template as { id: string; name: string; subject: string; body: string } | undefined;
      if (saved) {
        setTemplateForm({ templateId: saved.id, name: saved.name, subject: saved.subject, bodyText: saved.body });
      }
      notify({ kind: "ok", message: templateForm.templateId ? "Template updated." : "Template created." });
    }
  };

  const handleSaveCampaign = async () => {
    const payload = await act("save_campaign", {
      campaignId: campaignForm.campaignId || undefined,
      name: campaignForm.name,
      description: campaignForm.description,
      templateId: campaignForm.templateId,
      dailyLimit: campaignForm.dailyLimit === "" ? null : Number(campaignForm.dailyLimit),
      status: campaignForm.status,
    });
    if (payload) {
      const saved = payload.campaign as { id: string } | undefined;
      if (saved) setCampaignForm((prev) => ({ ...prev, campaignId: saved.id }));
      notify({ kind: "ok", message: campaignForm.campaignId ? "Campaign updated." : "Campaign created." });
    }
  };

  const handleAddSuppression = async () => {
    const payload = await act("add_suppression", {
      email: suppressionForm.email,
      reason: suppressionForm.reason,
      note: suppressionForm.note || undefined,
    });
    if (payload) {
      setSuppressionForm({ email: "", reason: "manual", note: "" });
      notify({ kind: "ok", message: "Suppression added permanently." });
    }
  };

  const handleSaveGmail = async () => {
    const payload = await act("save_gmail_credentials", {
      email: gmailForm.email.trim(),
      appPassword: gmailForm.appPassword,
      port: Number(gmailForm.port),
    });
    if (payload) {
      setGmailForm((prev) => ({ email: "", appPassword: "", port: prev.port }));
      notify({ kind: "ok", message: "Gmail SMTP credentials verified, encrypted and saved." });
    }
  };

  const handleTestGmail = async () => {
    const entered = gmailForm.email.trim() || gmailForm.appPassword;
    const payload = await act("test_gmail", {
      email: entered ? gmailForm.email.trim() : undefined,
      appPassword: entered ? gmailForm.appPassword : undefined,
      port: Number(gmailForm.port),
    });
    if (payload) {
      const test = payload.gmailTest as { ok?: boolean; email?: string; error?: string } | undefined;
      notify(
        test?.ok
          ? { kind: "ok", message: `Gmail SMTP connection OK${test.email ? ` (${test.email})` : ""}.` }
          : { kind: "error", message: test?.error ?? "Gmail connection test failed." },
      );
    }
  };

  const handleSendTestEmail = async () => {
    const payload = await act("send_test_email");
    if (payload) {
      const testEmail = payload.testEmail as { to?: string } | undefined;
      notify({ kind: "ok", message: `Test email sent to ${testEmail?.to ?? "your Gmail address"}.` });
    }
  };

  const gmailQueryMessage = useMemo(() => {
    if (!data) return null;
    if (!data.gmail.configured) return "Gmail is not connected. Add your Gmail address and 16-character App Password below.";
    if (!data.gmail.account || data.gmail.account.status === "disconnected") return "Gmail is not connected yet.";
    if (data.gmail.account.status === "error") return `Gmail needs attention: ${data.gmail.account.lastError ?? "unknown error"}`;
    return null;
  }, [data]);

  const filteredQueue = data?.queue ?? [];

  const settingsDirty = Object.keys(settingsEdits).length > 0;
  const settingsValue = (key: string): string => settingsEdits[key] ?? data?.settings[key] ?? "";
  const setSettingField = (key: string, value: string) => {
    setSettingsEdits((prev) => ({ ...prev, [key]: value }));
  };
  const heartbeatStale = data?.automation.workerHeartbeatAt
    ? Date.parse(data.generatedAt) - Date.parse(data.automation.workerHeartbeatAt) > 5 * 60 * 1000
    : false;

  if (!data) {
    return (
      <div className="grid min-h-screen place-items-center p-6">
        {loadError ? (
          <div className="w-full max-w-lg rounded-2xl border border-danger-100 bg-surface p-5 shadow-card">
            <div className="flex items-center gap-2 text-sm font-semibold text-danger-700">
              <AlertTriangle className="size-4" /> Dashboard could not load
            </div>
            <p className="mt-2 break-words text-xs leading-relaxed text-ink-muted">{loadError}</p>
            <p className="mt-2 text-xs leading-relaxed text-ink-faint">
              Check the database configuration and that the schema has been reset with{" "}
              <code className="font-mono">npm run db:reset -- --all</code>, then retry.
            </p>
            <Button className="mt-4" size="sm" variant="primary" loading={refreshing} onClick={() => void refresh()} icon={<RefreshCw className="size-3.5" />}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface px-5 py-4 text-sm text-ink-muted shadow-card">
            <Loader2 className="size-4 animate-spin" /> Loading private workspace…
          </div>
        )}
      </div>
    );
  }

  const { counts, automation, gmail } = data;
  const paused = automation.paused;
  const sendLimit = automation.allowance.effectiveLimit;
  const sendWidth = sendLimit > 0 ? Math.min(100, Math.round((automation.allowance.sentToday / sendLimit) * 100)) : 0;

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-line bg-surface/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1500px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="grid size-9 place-items-center rounded-xl bg-accent-700 text-sm font-bold text-white">A</div>
            <div>
              <p className="text-sm font-semibold tracking-tight text-ink">Aplify</p>
              <p className="text-[11px] text-ink-faint">Private automated prospecting · V3</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium",
                paused ? "border-danger-100 bg-danger-50 text-danger-700" : "border-positive-100 bg-positive-50 text-positive-700",
              )}
            >
              <span className={cn("size-1.5 rounded-full", paused ? "bg-danger-600" : "bg-positive-600")} />
              {paused ? "Automation paused" : "Automation active"}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void refresh()} loading={refreshing} icon={<RefreshCw className="size-3.5" />}>
              Refresh
            </Button>
            {paused ? (
              <Button
                size="sm"
                variant="primary"
                loading={busy === "resume"}
                onClick={async () => {
                  const result = await act("resume");
                  if (result) notify({ kind: "ok", message: "Automation resumed. Sending will respect the daily limit and ramp." });
                }}
                icon={<Play className="size-3.5" />}
              >
                Resume
              </Button>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                loading={busy === "pause"}
                onClick={async () => {
                  const result = await act("pause", { reason: "Paused manually by owner" });
                  if (result) notify({ kind: "ok", message: "Automation paused. No messages will be sent or generated." });
                }}
                icon={<Pause className="size-3.5" />}
              >
                Pause
              </Button>
            )}
            <form action="/api/admin/logout" method="post">
              <Button type="submit" size="sm" variant="ghost" icon={<LogOut className="size-3.5" />}>
                Sign out
              </Button>
            </form>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-[1500px] px-4 py-6 sm:px-6">
        {toast ? (
          <div
            className={cn(
              "fixed right-4 bottom-4 z-50 flex max-w-md items-start gap-2 rounded-xl border px-4 py-3 text-sm shadow-overlay",
              toast.kind === "error" ? "border-danger-100 bg-danger-50 text-danger-700" : "border-positive-100 bg-positive-50 text-positive-700",
            )}
            role="status"
          >
            {toast.kind === "error" ? <AlertTriangle className="mt-0.5 size-4 shrink-0" /> : <CheckCircle2 className="mt-0.5 size-4 shrink-0" />}
            <span className="leading-relaxed">{toast.message}</span>
          </div>
        ) : null}

        {paused ? (
          <div className="mb-4 flex flex-wrap items-start gap-3 rounded-2xl border border-danger-100 bg-danger-50 px-4 py-3 text-sm text-danger-700">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">Automation is paused — no new messages will be generated or sent.</p>
              <p className="mt-1 text-xs leading-relaxed">
                Reason: {automation.holdReason ?? "Manual pause"}
                {automation.holdSource ? ` · source: ${automation.holdSource}` : ""}
                {automation.holdAt ? ` · ${fmtDate(automation.holdAt)}` : ""}. Read-only sync and verification can still run.
              </p>
            </div>
          </div>
        ) : null}

        {!gmail.configured || gmail.account?.status === "error" ? (
          <div className="mb-4 flex flex-wrap items-start gap-3 rounded-2xl border border-caution-100 bg-caution-50 px-4 py-3 text-sm text-caution-700">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {!gmail.configured ? "Gmail is not connected yet." : "Gmail needs attention."}
              </p>
              <p className="mt-1 text-xs leading-relaxed">
                {!gmail.configured
                  ? "Add your Gmail address and a 16-character Google App Password in Gmail Settings to enable sending, test emails, replies and bounce sync."
                  : gmail.account?.lastError ?? "Run Test connection in Gmail Settings."}
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => setSection("gmail")} icon={<Mail className="size-3.5" />}>
              Open Gmail Settings
            </Button>
          </div>
        ) : null}

        <nav className="mb-6 flex gap-1 overflow-x-auto rounded-2xl border border-line bg-surface p-1.5 shadow-card">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            const badge =
              item.id === "leads"
                ? counts.leads.active
                : item.id === "verification"
                  ? counts.queue.pending
                  : item.id === "history"
                    ? counts.outreach.total
                    : null;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium transition-colors",
                  active ? "bg-accent-700 text-white shadow-card" : "text-ink-soft hover:bg-surface-sunken hover:text-ink",
                )}
              >
                <Icon className="size-3.5" />
                {item.label}
                {badge !== null && badge > 0 ? (
                  <span className={cn("rounded-full px-1.5 py-0.5 text-[10px]", active ? "bg-white/20 text-white" : "bg-surface-sunken text-ink-muted")}>
                    {badge.toLocaleString()}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {section === "overview" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Qualified verified leads" value={counts.leads.active} hint={`Only verified no-website leads · ${counts.leads.expired.toLocaleString()} expired`} />
              <Stat label="Discovery & staging" value={counts.businesses.active} hint={`${counts.businesses.unverified.toLocaleString()} awaiting website check · ${counts.businesses.noWebsite.toLocaleString()} no-website candidates`} />
              <Stat label="Verification progress" value={`${counts.queue.qualified.toLocaleString()} / ${counts.queue.total.toLocaleString()}`} hint={`${counts.queue.pending.toLocaleString()} pending · ${counts.queue.rejected.toLocaleString()} rejected`} />
              <Stat label="Sent today" value={`${automation.allowance.sentToday} / ${sendLimit}`} hint={`${automation.allowance.remainingToday} remaining today${automation.allowance.rampEnabled ? ` · ramp ${automation.allowance.rampCurrentLimit}/day` : ""} · ${counts.outreach.replied} replies · ${counts.outreach.bounced} bounces`} />
            </div>

            <Card
              title="Today's sending"
              subtitle="Hard limits are enforced by the send worker. Replies and bounces are read from Gmail; an excessive bounce rate pauses automation automatically."
            >
              <div className="grid gap-5 lg:grid-cols-[1.2fr_1fr]">
                <div>
                  <div className="mb-2 flex items-baseline justify-between text-xs text-ink-muted">
                    <span>Daily allowance usage</span>
                    <span className="font-medium text-ink">
                      {automation.allowance.sentToday} sent · {automation.allowance.remainingToday} left · limit {automation.allowance.effectiveLimit}
                    </span>
                  </div>
                  <div className="h-2.5 overflow-hidden rounded-full bg-surface-sunken">
                    <div className={cn("h-full rounded-full transition-all", sendWidth >= 100 ? "bg-caution-600" : "bg-accent-600")} style={{ width: `${sendWidth}%` }} />
                  </div>
                  <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
                    <div><dt className="text-ink-faint">Configured limit</dt><dd className="mt-0.5 font-medium text-ink">{automation.allowance.configuredLimit}/day</dd></div>
                    <div><dt className="text-ink-faint">Queue target</dt><dd className="mt-0.5 font-medium text-ink">{data.settings.campaign_daily_queue_target ?? "60"}</dd></div>
                    <div><dt className="text-ink-faint">Send delay</dt><dd className="mt-0.5 font-medium text-ink">{Number(data.settings.send_delay_ms ?? 2000) / 1000}s</dd></div>
                    <div><dt className="text-ink-faint">Paused jobs</dt><dd className="mt-0.5 font-medium text-ink">{data.jobSummary.running} running · {data.jobSummary.pending} pending</dd></div>
                  </dl>
                </div>
                <div className="rounded-xl border border-line bg-surface-muted p-3">
                  <p className="text-[11px] font-medium text-ink-muted uppercase">Pipeline snapshot</p>
                  <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                    <div className="flex justify-between gap-2"><span className="text-ink-muted">Staging businesses</span><span className="font-medium">{counts.businesses.active.toLocaleString()}</span></div>
                    <div className="flex justify-between gap-2"><span className="text-ink-muted">Unverified sites</span><span className="font-medium">{counts.businesses.unverified.toLocaleString()}</span></div>
                    <div className="flex justify-between gap-2"><span className="text-ink-muted">Verification pending</span><span className="font-medium">{counts.queue.pending.toLocaleString()}</span></div>
                    <div className="flex justify-between gap-2"><span className="text-ink-muted">Rejected / removed</span><span className="font-medium">{counts.queue.rejected.toLocaleString()}</span></div>
                    <div className="flex justify-between gap-2"><span className="text-ink-muted">Messages queued</span><span className="font-medium">{counts.messages.queued + counts.messages.retry}</span></div>
                    <div className="flex justify-between gap-2"><span className="text-ink-muted">Suppressions</span><span className="font-medium">{counts.suppressions.toLocaleString()}</span></div>
                  </div>
                </div>
              </div>
            </Card>

            <div className="grid gap-3 sm:grid-cols-3">
              <Card title="Gmail connection">
                <div className="flex items-center justify-between gap-2">
                  <Badge tone={gmail.configured && gmail.account?.status === "connected" ? toneFor("connected") : gmail.account?.status === "error" ? toneFor("error") : toneFor("pending")}>
                    {gmail.configured ? (gmail.account?.status ?? "connected") : "not connected"}
                  </Badge>
                  <Button size="sm" variant="secondary" onClick={() => setSection("gmail")}>Settings</Button>
                </div>
                <p className="mt-2 break-all font-mono text-[11px] text-ink-soft">{gmail.account?.email ?? "No Gmail account saved"}</p>
                <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
                  SMTP {gmail.host}:{gmail.account?.smtpPort ?? 465} · {gmail.account?.smtpSecurity === "starttls" ? "STARTTLS" : "TLS"}
                  {" · "}Last sync {fmtRelative(gmail.sync.lastSyncAt ?? gmail.account?.lastSyncAt)}
                </p>
              </Card>
              <Card title="Daily campaign status">
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="flex justify-between gap-2"><span className="text-ink-muted">Active campaigns</span><span className="font-medium">{data.campaigns.filter((campaign) => campaign.status === "active").length}</span></div>
                  <div className="flex justify-between gap-2"><span className="text-ink-muted">Queued / retry</span><span className="font-medium">{counts.messages.queued + counts.messages.retry}</span></div>
                  <div className="flex justify-between gap-2"><span className="text-ink-muted">Sent</span><span className="font-medium">{counts.outreach.sent}</span></div>
                  <div className="flex justify-between gap-2"><span className="text-ink-muted">Bounced / failed</span><span className="font-medium">{counts.outreach.bounced} / {counts.outreach.failedPermanent}</span></div>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">30-day bounce rate {pct(automation.safety.bounceRate)} ({automation.safety.bounced}/{automation.safety.sent}).</p>
              </Card>
              <Card title="Automation health">
                <div className="flex items-center justify-between gap-2">
                  <Badge tone={paused ? toneFor("paused") : toneFor("active")}>{paused ? "paused" : "active"}</Badge>
                  <span className="text-[11px] text-ink-faint">Worker {fmtRelative(automation.workerHeartbeatAt)}</span>
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-ink-soft">Last successful run: {fmtDate(automation.lastSuccessfulRunAt)}</p>
                <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">Last cron: {fmtDate(automation.lastCronAt)} · jobs {data.jobSummary.pending} pending / {data.jobSummary.failed} failed</p>
                <Button className="mt-2" size="sm" variant="ghost" onClick={() => setSection("health")}>System health</Button>
              </Card>
            </div>

            <div className="grid gap-5 xl:grid-cols-[1.25fr_1fr]">
              <Card title="Run a pipeline step now" subtitle="Each button enqueues a persistent job. A bounded worker pass starts after the response; the standalone worker keeps processing long queues.">
                <div className="grid gap-2 sm:grid-cols-2">
                  {JOB_ACTIONS.map((job) => (
                    <button
                      key={job.type}
                      type="button"
                      disabled={busy !== null}
                      onClick={async () => {
                        const result = await act("trigger_job", { type: job.type });
                        if (result) {
                          const deduped = Boolean(result.deduped);
                          notify({ kind: "ok", message: deduped ? `${job.label}: an active job already exists (${String((result.job as JobRow | undefined)?.status ?? "pending")}).` : `${job.label}: job queued.` });
                        }
                      }}
                      className="group flex items-start gap-2.5 rounded-xl border border-line bg-surface p-3 text-left transition-colors hover:border-accent-300 hover:bg-accent-50 disabled:opacity-60"
                    >
                      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-surface-sunken text-ink-muted group-hover:bg-accent-100 group-hover:text-accent-700">
                        {busy === "trigger_job" ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                      </span>
                      <span>
                        <span className="block text-xs font-semibold text-ink">{job.label}</span>
                        <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-muted">{job.help}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </Card>

              <Card title="Recent activity" subtitle="Worker, safety and campaign events.">
                <div className="scroll-slim max-h-[360px] space-y-1.5 overflow-y-auto pr-1">
                  {data.jobEvents.length === 0 ? <p className="text-xs text-ink-faint">No activity recorded yet.</p> : null}
                  {data.jobEvents.slice(0, 30).map((event) => (
                    <div key={event.id} className="flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-muted">
                      <span
                        className={cn(
                          "mt-1.5 size-1.5 shrink-0 rounded-full",
                          event.level === "error" ? "bg-danger-600" : event.level === "warn" ? "bg-caution-600" : "bg-accent-500",
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-xs leading-relaxed text-ink-soft">{event.message}</p>
                        <p className="mt-0.5 text-[10px] text-ink-faint">
                          {fmtRelative(event.created_at)} · {event.job_type ?? "system"}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            </div>

            <Card title="Recent jobs" subtitle="Idempotent queue rows. Failed jobs can be retried; repeated daily cron pings never create duplicates.">
              <JobsTable jobs={data.jobs.slice(0, 12)} busy={busy} onRetry={(jobId) => void act("retry_job", { jobId })} />
            </Card>
          </div>
        ) : null}

        {section === "leads" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Active qualified leads" value={counts.leads.active} hint="Only emails that passed Stage 1 + Stage 2 SMTP and have no official website" />
              <Stat label="Total lead rows" value={counts.leads.total} hint={`${counts.leads.expired} expired (removed by 20-day cleanup)`} />
              <Stat label="Messages queued / retrying" value={counts.messages.queued + counts.messages.retry} hint={`${counts.messages.sent} sent · ${counts.messages.failedPermanent} permanently failed`} />
              <Stat label="Businesses without website" value={counts.businesses.noWebsite} hint={`${counts.businesses.hasWebsite} disqualified · ${counts.businesses.unverified} unverified`} />
            </div>
            <Card
              title="Qualified leads"
              subtitle="Leads appear here only after Stage 1 DNS checks, Stage 2 SMTP mailbox signal (non-catch-all), website disqualification and suppression/duplicate checks. Data expires after the retention window."
            >
              <div className="overflow-x-auto">
                <table className="w-full min-w-[980px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Business", "Email", "Category / location", "Verification", "Qualified", "Expires", "Website evidence"].map((header) => (
                        <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.leads.map((lead) => (
                      <tr key={lead.id} className="align-top hover:bg-surface-muted">
                        <td className="px-3 py-2.5">
                          <p className="font-medium text-ink">{lead.business_name}</p>
                          <p className="mt-0.5 text-[10px] text-ink-faint">{lead.email_source ?? "source"} · {lead.business_id}</p>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-ink-soft">{lead.email}</td>
                        <td className="px-3 py-2.5 text-ink-soft">
                          <p>{lead.category ?? lead.trade_key ?? "—"}</p>
                          <p className="text-[10px] text-ink-faint">{[lead.city, lead.region, lead.country].filter(Boolean).join(", ") || "—"}</p>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone={toneFor(lead.confidence)}>{lead.confidence} confidence</Badge>
                          <p className="mt-1 text-[10px] text-ink-faint">{lead.verification_method ?? "dns_mx+smtp_rcpt"}</p>
                        </td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(lead.qualified_at)}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(lead.expires_at)}</td>
                        <td className="max-w-[260px] px-3 py-2.5">
                          <Badge tone={toneFor(lead.website_status)}>{lead.website_status}</Badge>
                          <p className="mt-1 break-words text-[10px] leading-relaxed text-ink-faint">{evidenceText(lead.website_evidence)}</p>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.leads.length === 0 ? (
                  <p className="px-3 py-10 text-center text-xs text-ink-muted">
                    No qualified leads yet. Run discovery, qualify websites, then verify emails. Only verified no-website businesses with confirmed mailboxes are stored here.
                  </p>
                ) : null}
              </div>
            </Card>
          </div>
        ) : null}

        {section === "verification" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Pending queue" value={counts.queue.pending} hint="Unverified addresses only; never shown as qualified leads" />
              <Stat label="Qualified" value={counts.queue.qualified} hint="Passed both stages and saved as self-contained qualified leads" />
              <Stat label="Rejected / removed" value={counts.queue.rejected} hint="Purged from staging and main database; only minimal reason retained" />
              <Stat label="Websites awaiting check" value={counts.businesses.unverified} hint="Emails wait until their business's website status is decided" />
            </div>
            <Card
              title="Two-stage email verification"
              subtitle="Stage 1: syntax, normalization, junk/disposable checks, DNS/MX. Stage 2: independent DNS/MX recheck + SMTP RCPT signal with a random catch-all probe. Only addresses that pass both stages and belong to a confirmed no-website business are kept. SMTP acceptance is a strong provider signal, not a delivery guarantee."
            >
              <div className="mb-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setQueueFilter("pending")}
                  className={cn(
                    "rounded-full border px-3 py-1 text-[11px] font-medium transition-colors",
                    queueFilter === "pending" ? "border-accent-600 bg-accent-700 text-white" : "border-line bg-surface text-ink-soft hover:bg-surface-muted",
                  )}
                >
                  Pending queue ({counts.queue.pending.toLocaleString()})
                </button>
                <button
                  type="button"
                  onClick={() => setQueueFilter("rejected")}
                  className={cn(
                    "rounded-full border px-3 py-1 text-[11px] font-medium transition-colors",
                    queueFilter === "rejected" ? "border-accent-600 bg-accent-700 text-white" : "border-line bg-surface text-ink-soft hover:bg-surface-muted",
                  )}
                >
                  Recent rejections ({counts.queue.rejected.toLocaleString()})
                </button>
              </div>
              {queueFilter === "pending" ? (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[1040px] text-left text-xs">
                    <thead className="bg-surface-muted text-[11px] text-ink-muted">
                      <tr>
                        {["Email (staging only)", "Business", "Stage 1", "Stage 2", "Attempts", "Next attempt / reason"].map((header) => (
                          <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {filteredQueue.map((row) => (
                        <tr key={row.id} className="align-top hover:bg-surface-muted">
                          <td className="px-3 py-2.5 font-mono text-[11px] text-ink-soft">{row.email}</td>
                          <td className="px-3 py-2.5">
                            <p className="font-medium text-ink">{row.business_name}</p>
                            <p className="mt-0.5 text-[10px] text-ink-faint">{[row.city, row.country].filter(Boolean).join(", ") || "—"} · website: {row.website_status}</p>
                          </td>
                          <td className="max-w-[190px] px-3 py-2.5">
                            <Badge tone={toneFor(row.stage1_status)}>{row.stage1_status}</Badge>
                            <p className="mt-1 break-words text-[10px] leading-relaxed text-ink-faint">{stageText(row.stage1_result)}</p>
                          </td>
                          <td className="max-w-[210px] px-3 py-2.5">
                            <Badge tone={toneFor(row.stage2_status)}>{row.stage2_status}</Badge>
                            <p className="mt-1 break-words text-[10px] leading-relaxed text-ink-faint">{stageText(row.stage2_result)}</p>
                          </td>
                          <td className="px-3 py-2.5 text-ink-muted">{row.attempts} / {row.stage2_attempts}</td>
                          <td className="max-w-[240px] px-3 py-2.5 text-[10px] leading-relaxed text-ink-muted">
                            {row.next_attempt_at ? <p>Retry {fmtDate(row.next_attempt_at)}</p> : null}
                            {row.last_error ? <p className="break-words text-ink-faint">{row.last_error}</p> : null}
                            <p className="text-ink-faint">Updated {fmtRelative(row.updated_at)}</p>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {filteredQueue.length === 0 ? <p className="px-3 py-10 text-center text-xs text-ink-muted">No unverified addresses are waiting.</p> : null}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] text-left text-xs">
                    <thead className="bg-surface-muted text-[11px] text-ink-muted">
                      <tr>
                        {["Business", "Stage", "Reason", "Provider detail", "When"].map((header) => (
                          <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {data.recentRejections.map((row) => (
                        <tr key={row.id} className="align-top hover:bg-surface-muted">
                          <td className="px-3 py-2.5 font-medium text-ink">{row.business_name || "Unknown business"}</td>
                          <td className="px-3 py-2.5 text-ink-muted">{row.stage ? `Stage ${row.stage}` : "Website"}</td>
                          <td className="px-3 py-2.5"><Badge tone={toneFor("rejected")}>{row.reason.replaceAll("_", " ")}</Badge></td>
                          <td className="max-w-[340px] px-3 py-2.5 text-[10px] leading-relaxed text-ink-muted">{row.detail ?? "—"}</td>
                          <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {data.recentRejections.length === 0 ? <p className="px-3 py-10 text-center text-xs text-ink-muted">No rejected addresses recorded yet.</p> : null}
                </div>
              )}
            </Card>
          </div>
        ) : null}

        {section === "campaigns" ? (
          <div className="grid gap-5 xl:grid-cols-[1.15fr_1fr]">
            <div className="space-y-5">
              <Card
                title="Campaigns"
                subtitle="Active campaigns receive scheduled messages from qualified leads. Sending is always capped by the global daily limit, per-campaign limit and ramp."
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Plus className="size-3.5" />}
                    onClick={() => {
                      const defaultTemplate = data.templates.find((template) => template.active)?.id ?? data.templates[0]?.id ?? "";
                      setCampaignForm({ campaignId: "", name: "", description: "", templateId: defaultTemplate, dailyLimit: "", status: "active" });
                    }}
                  >
                    New campaign
                  </Button>
                }
              >
                <div className="space-y-3">
                  {data.campaigns.map((campaign) => (
                    <div key={campaign.id} className="rounded-xl border border-line bg-surface-muted p-3.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-semibold text-ink">{campaign.name}</p>
                            <Badge tone={toneFor(campaign.status)}>{campaign.status}</Badge>
                          </div>
                          <p className="mt-1 text-xs text-ink-muted">{campaign.description || "No description"}</p>
                          <p className="mt-1 text-[11px] text-ink-faint">
                            Template: {campaign.templateName ?? "—"} · limit: {campaign.daily_limit ?? "global"} · sent today: {campaign.sentToday}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              setCampaignForm({
                                campaignId: campaign.id,
                                name: campaign.name,
                                description: campaign.description ?? "",
                                templateId: campaign.template_id ?? "",
                                dailyLimit: campaign.daily_limit === null ? "" : String(campaign.daily_limit),
                                status: campaign.status,
                              })
                            }
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={busy === "set_campaign_status"}
                            onClick={() => void act("set_campaign_status", { campaignId: campaign.id, status: campaign.status === "active" ? "paused" : "active" })}
                          >
                            {campaign.status === "active" ? "Pause" : "Activate"}
                          </Button>
                        </div>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {["queued", "retry", "sending", "sent", "skipped", "failed_permanent"].map((status) => (
                          <Badge key={status} tone={toneFor(status)}>
                            {status.replace("_", " ")}: {campaign.counts[status] ?? 0}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  ))}
                  {data.campaigns.length === 0 ? <p className="text-xs text-ink-muted">No campaigns yet.</p> : null}
                </div>
              </Card>

              <Card title={campaignForm.campaignId ? "Edit campaign" : "New campaign"} subtitle="Only leads with active status, verified email, no official website, not suppressed and never contacted are eligible.">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Name">
                    <input className={INPUT} value={campaignForm.name} onChange={(event) => setCampaignForm((prev) => ({ ...prev, name: event.target.value }))} placeholder="Website outreach" />
                  </Field>
                  <Field label="Template">
                    <select className={INPUT} value={campaignForm.templateId} onChange={(event) => setCampaignForm((prev) => ({ ...prev, templateId: event.target.value }))}>
                      <option value="">Select a template…</option>
                      {data.templates.map((template) => (
                        <option key={template.id} value={template.id}>
                          {template.name}{template.active ? "" : " (inactive)"}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Description" hint="Internal note shown in this dashboard only.">
                    <input className={INPUT} value={campaignForm.description} onChange={(event) => setCampaignForm((prev) => ({ ...prev, description: event.target.value }))} placeholder="Automated daily outreach" />
                  </Field>
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Daily limit" hint="Blank uses global limit.">
                      <input className={INPUT} type="number" min={1} max={50} value={campaignForm.dailyLimit} onChange={(event) => setCampaignForm((prev) => ({ ...prev, dailyLimit: event.target.value }))} placeholder="Global" />
                    </Field>
                    <Field label="Status">
                      <select className={INPUT} value={campaignForm.status} onChange={(event) => setCampaignForm((prev) => ({ ...prev, status: event.target.value }))}>
                        <option value="active">Active</option>
                        <option value="paused">Paused</option>
                      </select>
                    </Field>
                  </div>
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button variant="primary" loading={busy === "save_campaign"} disabled={!campaignForm.name.trim() || !campaignForm.templateId} onClick={() => void handleSaveCampaign()} icon={<Save className="size-3.5" />}>
                    {campaignForm.campaignId ? "Save campaign" : "Create campaign"}
                  </Button>
                  {campaignForm.campaignId ? (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        const defaultTemplate = data.templates.find((template) => template.active)?.id ?? data.templates[0]?.id ?? "";
                        setCampaignForm({ campaignId: "", name: "", description: "", templateId: defaultTemplate, dailyLimit: "", status: "active" });
                      }}
                    >
                      Cancel edit
                    </Button>
                  ) : null}
                </div>
              </Card>
            </div>

            <div className="space-y-5">
              <Card
                title="Email templates"
                subtitle="Variables: {{business_name}}, {{category}}, {{trade}}, {{city}}, {{region}}, {{country}}, {{email}}, {{source}}, {{sender_name}}, {{unsubscribe_url}}. The unsubscribe link is required for safe outreach."
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Plus className="size-3.5" />}
                    onClick={() => setTemplateForm({ templateId: "", name: "", subject: "", bodyText: "" })}
                  >
                    New template
                  </Button>
                }
              >
                <div className="space-y-2">
                  {data.templates.map((template) => (
                    <div key={template.id} className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-line bg-surface-muted p-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-xs font-semibold text-ink">{template.name}</p>
                          <Badge tone={template.active ? toneFor("active") : undefined}>{template.active ? "active" : "inactive"}</Badge>
                        </div>
                        <p className="mt-1 truncate text-[11px] text-ink-muted">{template.subject}</p>
                        <p className="mt-0.5 text-[10px] text-ink-faint">{template.id}</p>
                      </div>
                      <div className="flex gap-1.5">
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => setTemplateForm({ templateId: template.id, name: template.name, subject: template.subject, bodyText: template.body })}
                        >
                          Edit
                        </Button>
                        <Button size="sm" variant="secondary" loading={busy === "toggle_template"} onClick={() => void act("toggle_template", { templateId: template.id })}>
                          {template.active ? "Disable" : "Enable"}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act("delete_template", { templateId: template.id })}>

                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="mt-4 rounded-xl border border-line p-3">
                  <p className="mb-3 text-xs font-semibold text-ink">{templateForm.templateId ? `Edit template (${templateForm.templateId})` : "New template"}</p>
                  <div className="space-y-3">
                    <Field label="Name">
                      <input className={INPUT} value={templateForm.name} onChange={(event) => setTemplateForm((prev) => ({ ...prev, name: event.target.value }))} />
                    </Field>
                    <Field label="Subject">
                      <input className={INPUT} value={templateForm.subject} onChange={(event) => setTemplateForm((prev) => ({ ...prev, subject: event.target.value }))} />
                    </Field>
                    <Field label="Body" hint="Plain text. Keep {{unsubscribe_url}} in every template.">
                      <textarea className={cn(TEXTAREA, "min-h-44 font-mono text-[11px] leading-relaxed")} value={templateForm.bodyText} onChange={(event) => setTemplateForm((prev) => ({ ...prev, bodyText: event.target.value }))} />
                    </Field>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button variant="primary" loading={busy === "save_template"} disabled={!templateForm.name.trim() || !templateForm.subject.trim() || !templateForm.bodyText.trim()} onClick={() => void handleSaveTemplate()} icon={<Save className="size-3.5" />}>
                      {templateForm.templateId ? "Save template" : "Create template"}
                    </Button>
                    {templateForm.templateId ? (
                      <Button variant="ghost" onClick={() => setTemplateForm({ templateId: "", name: "", subject: "", bodyText: "" })}>
                        Cancel edit
                      </Button>
                    ) : null}
                  </div>
                </div>
              </Card>

              <Card title="Suppressions" subtitle="Permanent do-not-contact list. Unsubscribe/opt-out suppressions never expire and are never removed by retention cleanup.">
                <div className="grid gap-2 sm:grid-cols-[1.2fr_0.8fr]">
                  <Field label="Email address">
                    <input className={INPUT} type="email" value={suppressionForm.email} onChange={(event) => setSuppressionForm((prev) => ({ ...prev, email: event.target.value }))} placeholder="person@business.com" />
                  </Field>
                  <Field label="Reason">
                    <select className={INPUT} value={suppressionForm.reason} onChange={(event) => setSuppressionForm((prev) => ({ ...prev, reason: event.target.value }))}>
                      <option value="manual">Manual</option>
                      <option value="complaint">Complaint</option>
                      <option value="unsubscribe">Unsubscribe / opt-out</option>
                    </select>
                  </Field>
                </div>
                <Field label="Note (optional)">
                  <input className={cn(INPUT, "mt-2")} value={suppressionForm.note} onChange={(event) => setSuppressionForm((prev) => ({ ...prev, note: event.target.value }))} placeholder="Why this address was suppressed" />
                </Field>
                <Button className="mt-3" variant="primary" size="sm" loading={busy === "add_suppression"} disabled={!suppressionForm.email.trim()} onClick={() => void handleAddSuppression()} icon={<Plus className="size-3.5" />}>
                  Add permanent suppression
                </Button>
                <div className="scroll-slim mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
                  {data.suppressions.map((row) => (
                    <div key={row.email} className="rounded-lg border border-line bg-surface-muted px-3 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-ink-soft">{row.email}</span>
                        <Badge tone={row.reason === "unsubscribe" ? "bg-danger-50 text-danger-700 border-danger-100" : undefined}>{row.reason}</Badge>
                      </div>
                      <p className="mt-1 text-[10px] text-ink-faint">
                        {row.source ?? "system"} · {fmtDate(row.updated_at)}{row.note ? ` · ${row.note}` : ""}
                      </p>
                    </div>
                  ))}
                  {data.suppressions.length === 0 ? <p className="text-xs text-ink-faint">No suppressions yet.</p> : null}
                </div>
              </Card>
            </div>
          </div>
        ) : null}

        {section === "gmail" ? (
          <div className="grid gap-5 xl:grid-cols-[1fr_1.25fr]">
            <div className="space-y-5">
              <Card title="Gmail SMTP connection" subtitle="Gmail address + 16-character Google App Password. No Google Cloud project or OAuth needed. The App Password is verified before saving, encrypted at rest with AES-256-GCM, and never returned to the browser.">
                {gmailQueryMessage ? (
                  <div className="mb-3 rounded-xl border border-caution-100 bg-caution-50 px-3 py-2 text-xs leading-relaxed text-caution-700">{gmailQueryMessage}</div>
                ) : null}
                <dl className="space-y-2 text-xs">
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">SMTP host</dt><dd className="font-mono text-[11px] text-ink-soft">{gmail.host}:{gmail.account?.smtpPort ?? 465} ({gmail.account?.smtpSecurity === "starttls" ? "STARTTLS" : "TLS"})</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Account</dt><dd className="font-mono text-[11px] text-ink-soft">{gmail.account?.email ?? "Not connected"}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Status</dt><dd><Badge tone={toneFor(gmail.account?.status ?? "disconnected")}>{gmail.account?.status ?? "disconnected"}</Badge></dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Connected</dt><dd className="text-ink-soft">{fmtDate(gmail.account?.connectedAt)}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Last connection check</dt><dd className="text-ink-soft">{fmtDate(gmail.account?.lastCheckedAt)}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-ink-muted">Last inbox sync</dt><dd className="text-ink-soft">{fmtDate(gmail.sync.lastSyncAt ?? gmail.account?.lastSyncAt)}</dd></div>
                </dl>
                {gmail.account?.lastError ? (
                  <p className="mt-3 break-words rounded-lg border border-danger-100 bg-danger-50 px-3 py-2 text-[11px] leading-relaxed text-danger-700">{gmail.account.lastError}</p>
                ) : null}
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <Field label="Gmail address">
                    <input
                      className={INPUT}
                      type="email"
                      autoComplete="username"
                      value={gmailForm.email}
                      onChange={(event) => setGmailForm((prev) => ({ ...prev, email: event.target.value }))}
                      placeholder="you@gmail.com"
                    />
                  </Field>
                  <Field label="Google App Password" hint="16 letters from Google; spaces are ignored. Never shown again after saving.">
                    <input
                      className={INPUT}
                      type="password"
                      autoComplete="new-password"
                      value={gmailForm.appPassword}
                      onChange={(event) => setGmailForm((prev) => ({ ...prev, appPassword: event.target.value }))}
                      placeholder={gmail.configured ? "Re-enter only to replace saved password" : "abcd efgh ijkl mnop"}
                    />
                  </Field>
                  <Field label="SMTP port">
                    <select className={INPUT} value={gmailForm.port} onChange={(event) => setGmailForm((prev) => ({ ...prev, port: event.target.value }))}>
                      <option value="465">465 — TLS (recommended)</option>
                      <option value="587">587 — STARTTLS</option>
                    </select>
                  </Field>
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="md"
                    loading={busy === "save_gmail_credentials"}
                    disabled={!gmailForm.email.trim() || !gmailForm.appPassword.trim()}
                    onClick={() => void handleSaveGmail()}
                    icon={<Save className="size-3.5" />}
                  >
                    Save credentials
                  </Button>
                  <Button size="md" variant="secondary" loading={busy === "test_gmail"} onClick={() => void handleTestGmail()}>
                    Test connection
                  </Button>
                  <Button size="md" variant="secondary" loading={busy === "send_test_email"} disabled={!gmail.configured} onClick={() => void handleSendTestEmail()}>
                    Send test email
                  </Button>
                  {gmail.account?.email ? (
                    <Button
                      size="md"
                      variant="ghost"
                      loading={busy === "disconnect_gmail"}
                      onClick={async () => {
                        const result = await act("disconnect_gmail");
                        if (result) {
                          setGmailForm((prev) => ({ email: "", appPassword: "", port: prev.port }));
                          notify({ kind: "ok", message: "Gmail disconnected and encrypted App Password cleared." });
                        }
                      }}
                    >
                      Disconnect
                    </Button>
                  ) : null}
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
                  Test connection checks the entered values without saving; leave both fields blank to test the saved account. Send test email uses the saved connection.
                </p>
              </Card>

              <Card title="How to create a Gmail App Password" subtitle="One-time setup in your Google Account — no Google Cloud Console.">
                <ol className="list-decimal space-y-2 pl-4 text-xs leading-relaxed text-ink-soft">
                  <li>Turn on <strong>2-Step Verification</strong> for your Google Account.</li>
                  <li>Open <code className="font-mono text-[11px]">myaccount.google.com/apppasswords</code>, create an App Password named <strong>Aplify</strong>, and copy the 16-character code.</li>
                  <li>Optional: in Gmail settings, enable <strong>IMAP</strong> so replies and bounce notifications can be read for automatic suppression. SMTP sending works even if IMAP is off.</li>
                  <li>Paste your Gmail address and App Password above, choose port 465 TLS (or 587 STARTTLS), click <strong>Save credentials</strong>, then <strong>Test connection</strong> and <strong>Send test email</strong>.</li>
                  <li>If you use Gmail&apos;s &quot;less secure app&quot; error, create a new App Password; regular Gmail passwords are not accepted.</li>
                </ol>
              </Card>
            </div>

            <Card
              title="Sending, verification & safety settings"
              subtitle="Conservative defaults: 15/day (max 50), 2s delay between sends, automatic pause when the 30-day bounce rate exceeds the threshold after the minimum sample."
              action={
                <Button size="sm" variant="ghost" disabled={!settingsDirty} onClick={() => { setSettingsEdits({}); }}>
                  Reset unsaved
                </Button>
              }
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Daily send limit" hint="Global cap per UTC day (1–50).">
                  <input className={INPUT} type="number" min={1} max={50} value={settingsValue("daily_send_limit")} onChange={(event) => setSettingField("daily_send_limit", event.target.value)} />
                </Field>
                <Field label="Maximum daily limit" hint="Hard ceiling; daily limit cannot exceed this (max 50).">
                  <input className={INPUT} type="number" min={1} max={50} value={settingsValue("max_daily_send_limit")} onChange={(event) => setSettingField("max_daily_send_limit", event.target.value)} />
                </Field>
                <Field label="Send delay (ms)" hint="Delay between messages (0–60000). 2000 = 2 seconds.">
                  <input className={INPUT} type="number" min={0} max={60000} step={500} value={settingsValue("send_delay_ms")} onChange={(event) => setSettingField("send_delay_ms", event.target.value)} />
                </Field>
                <Field label="Sender name" hint="Used as {{sender_name}} in templates and the From display name.">
                  <input className={INPUT} value={settingsValue("sender_name")} onChange={(event) => setSettingField("sender_name", event.target.value)} placeholder="Aplify" />
                </Field>
                <Field label="Bounce pause threshold" hint="Decimal 0.01–0.5 (0.05 = 5%) over 30 days.">
                  <input className={INPUT} type="number" min={0.01} max={0.5} step={0.01} value={settingsValue("bounce_pause_threshold")} onChange={(event) => setSettingField("bounce_pause_threshold", event.target.value)} />
                </Field>
                <Field label="Minimum bounce sample" hint="Don't auto-pause until this many sends exist in 30 days.">
                  <input className={INPUT} type="number" min={1} max={500} value={settingsValue("bounce_min_sample")} onChange={(event) => setSettingField("bounce_min_sample", event.target.value)} />
                </Field>
                <Field label="Verification concurrency" hint="Parallel website/SMTP checks (1–16).">
                  <input className={INPUT} type="number" min={1} max={16} value={settingsValue("verification_concurrency")} onChange={(event) => setSettingField("verification_concurrency", event.target.value)} />
                </Field>
                <Field label="Verification max attempts" hint="Retries for temporary DNS/SMTP failures (1–10).">
                  <input className={INPUT} type="number" min={1} max={10} value={settingsValue("verification_max_attempts")} onChange={(event) => setSettingField("verification_max_attempts", event.target.value)} />
                </Field>
                <Field label="SMTP timeout (ms)" hint="Port 25 probe timeout per MX host (1000–30000).">
                  <input className={INPUT} type="number" min={1000} max={30000} step={500} value={settingsValue("verification_smtp_timeout_ms")} onChange={(event) => setSettingField("verification_smtp_timeout_ms", event.target.value)} />
                </Field>
                <Field label="Discovery max records" hint="Records ingested per daily discovery job (10–500).">
                  <input className={INPUT} type="number" min={10} max={500} step={10} value={settingsValue("discovery_max_records")} onChange={(event) => setSettingField("discovery_max_records", event.target.value)} />
                </Field>
                <Field label="Discovery query budget" hint="Overpass tile queries per daily job (1–20).">
                  <input className={INPUT} type="number" min={1} max={20} value={settingsValue("discovery_query_budget")} onChange={(event) => setSettingField("discovery_query_budget", event.target.value)} />
                </Field>
                <Field label="Campaign queue target" hint="Scheduled messages kept ready per active campaign (1–300).">
                  <input className={INPUT} type="number" min={1} max={300} value={settingsValue("campaign_daily_queue_target")} onChange={(event) => setSettingField("campaign_daily_queue_target", event.target.value)} />
                </Field>
                <Field label="Retention window (days)" hint="Leads, queue rows and message bodies older than this are deleted; suppressions/history remain.">
                  <input className={INPUT} type="number" min={1} max={90} value={settingsValue("retention_days")} onChange={(event) => setSettingField("retention_days", event.target.value)} />
                </Field>
                <div className="flex flex-col justify-center gap-2 rounded-xl border border-line bg-surface-muted p-3">
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("verification_smtp_enabled") === "true"} onChange={(event) => setSettingField("verification_smtp_enabled", event.target.checked ? "true" : "false")} />
                    SMTP Stage 2 enabled
                  </label>
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("send_ramp_enabled") === "true"} onChange={(event) => setSettingField("send_ramp_enabled", event.target.checked ? "true" : "false")} />
                    Conservative sending ramp
                  </label>
                  <Field label="Current ramp limit" hint="Starts here; +5 after 7 healthy days, capped by daily limit.">
                    <input className={INPUT} type="number" min={1} max={50} value={settingsValue("ramp_current_limit")} onChange={(event) => setSettingField("ramp_current_limit", event.target.value)} />
                  </Field>
                </div>
              </div>
              <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
                If SMTP verification is disabled, uncertain addresses are rejected rather than promoted — only SMTP-accepted, non-catch-all addresses enter the high-confidence lead pool.
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <Button variant="primary" loading={busy === "save_settings"} onClick={() => void handleSaveSettings()} icon={<Save className="size-3.5" />}>
                  Save settings
                </Button>
                {settingsDirty ? <span className="text-[11px] text-caution-700">Unsaved changes</span> : null}
              </div>
            </Card>
          </div>
        ) : null}

        {section === "history" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
              <Stat label="Total outreach records" value={counts.outreach.total} hint="Permanent duplicate-prevention ledger" />
              <Stat label="Sent" value={counts.outreach.sent} hint={`${automation.allowance.sentToday} sent today (UTC)`} />
              <Stat label="Replied" value={counts.outreach.replied} hint="Detected from Gmail inbox sync" />
              <Stat label="Bounced" value={counts.outreach.bounced} hint={`Rate ${pct(automation.safety.bounceRate)} over 30 days`} />
              <Stat label="Unsubscribed / failed" value={`${counts.outreach.unsubscribed} / ${counts.outreach.failedPermanent}`} hint="Suppressed addresses are never contacted again" />
            </div>
            <Card title="Outreach history" subtitle="Permanent minimal ledger keyed by email + business identity. Kept across retention cleanup and checked before any new send.">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1000px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Status", "Recipient / business", "Subject", "Sent", "Replied", "Bounced", "Campaign / error"].map((header) => (
                        <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.outreachHistory.map((row) => (
                      <tr key={row.id} className="align-top hover:bg-surface-muted">
                        <td className="px-3 py-2.5"><Badge tone={toneFor(row.status)}>{row.status.replace("_", " ")}</Badge></td>
                        <td className="px-3 py-2.5">
                          <p className="font-mono text-[11px] text-ink-soft">{row.email}</p>
                          <p className="mt-0.5 text-[10px] text-ink-faint">{row.business_name ?? row.business_key}</p>
                        </td>
                        <td className="max-w-[280px] px-3 py-2.5 text-ink-soft">{row.subject ?? "—"}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.sent_at)}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.replied_at)}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.bounced_at)}</td>
                        <td className="max-w-[220px] px-3 py-2.5">
                          <p className="text-ink-muted">{row.campaign_id ?? "—"}</p>
                          {row.error ? <p className="mt-0.5 break-words text-[10px] text-danger-700">{row.error}</p> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.outreachHistory.length === 0 ? <p className="px-3 py-10 text-center text-xs text-ink-muted">No outreach yet. Generate campaign messages once qualified leads exist, then send when Gmail is connected.</p> : null}
              </div>
            </Card>
            <Card title="Recent outreach messages" subtitle="Scheduled/sending queue details including retries. Temporary message bodies are deleted by retention cleanup after the window.">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[980px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Status", "Recipient", "Subject", "Campaign", "Attempts", "Scheduled", "Next attempt", "Error"].map((header) => (
                        <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.outreachMessages.map((row) => (
                      <tr key={row.id} className="align-top hover:bg-surface-muted">
                        <td className="px-3 py-2.5"><Badge tone={toneFor(row.status)}>{row.status.replace("_", " ")}</Badge></td>
                        <td className="px-3 py-2.5 font-mono text-[11px] text-ink-soft">{row.email}</td>
                        <td className="max-w-[260px] px-3 py-2.5 text-ink-soft">{row.subject}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.campaign_id}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.attempts}/{row.max_attempts}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.scheduled_at)}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.next_attempt_at)}</td>
                        <td className="max-w-[220px] px-3 py-2.5 break-words text-[10px] text-danger-700">{row.error ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.outreachMessages.length === 0 ? <p className="px-3 py-8 text-center text-xs text-ink-muted">No generated messages yet.</p> : null}
              </div>
            </Card>
          </div>
        ) : null}

        {section === "health" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Database" value={data.database.kind === "remote" ? "Turso (remote)" : "SQLite (local)"} hint={data.database.label} />
              <Stat label="Worker heartbeat" value={fmtRelative(data.automation.workerHeartbeatAt)} hint={data.automation.workerHeartbeatId ?? "No worker heartbeat yet"} />
              <Stat label="Job queue" value={`${data.jobSummary.pending + data.jobSummary.running}`} hint={`${data.jobSummary.pending} pending · ${data.jobSummary.running} running · ${data.jobSummary.failed} failed`} />
              <Stat label="Last successful run" value={fmtDate(data.automation.lastSuccessfulRunAt)} hint={data.automation.lastCronAt ? `Last cron trigger ${fmtDate(data.automation.lastCronAt)} · day ${data.automation.lastCronDay ?? "—"}` : "Cron has not pinged yet"} />
            </div>
            <Card
              title="System health"
              subtitle="Cron endpoints enqueue/resume persistent jobs; they never perform long work inline. Run `npm run worker` for continuous background processing, or ping `/api/cron/worker` frequently."
              action={
                <Button size="sm" variant="secondary" loading={busy === "run_worker"} icon={<Play className="size-3.5" />} onClick={async () => { const result = await act("run_worker"); if (result) notify({ kind: "ok", message: "A bounded worker pass was scheduled after the response." }); }}>
                  Run worker pass now
                </Button>
              }
            >
              <div className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-line bg-surface-muted p-3">
                  <p className="text-[11px] font-medium text-ink-muted uppercase">Daily cron</p>
                  <p className="mt-1.5 break-all font-mono text-[11px] text-ink-soft">GET/POST /api/cron/daily</p>
                  <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">Header: Authorization: Bearer $CRON_SECRET. Idempotent per UTC day; safe to ping repeatedly. Recommended 06:00 UTC.</p>
                </div>
                <div className="rounded-xl border border-line bg-surface-muted p-3">
                  <p className="text-[11px] font-medium text-ink-muted uppercase">Worker cron</p>
                  <p className="mt-1.5 break-all font-mono text-[11px] text-ink-soft">GET/POST /api/cron/worker</p>
                  <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">Same Bearer secret. Bounded pass after response. Ping every 5–15 minutes when no standalone worker is running.</p>
                </div>
                <div className="rounded-xl border border-line bg-surface-muted p-3">
                  <p className="text-[11px] font-medium text-ink-muted uppercase">Standalone worker</p>
                  <p className="mt-1.5 font-mono text-[11px] text-ink-soft">npm run worker</p>
                  <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">Recommended: keep this running alongside the web app. It polls the shared database queue and resumes pending/retry jobs. A local machine must stay awake; for 24/7 automation host the app and worker on an always-on server, or schedule both cron endpoints externally.</p>
                </div>
                <div className="rounded-xl border border-line bg-surface-muted p-3">
                  <p className="text-[11px] font-medium text-ink-muted uppercase">Gmail inbox sync (IMAP)</p>
                  <p className="mt-1.5 text-[11px] text-ink-soft">{fmtDate(data.automation.lastGmailSyncAt)}</p>
                  <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">Optional IMAP sync using the same encrypted App Password reads replies and bounces, suppresses addresses and can pause sending automatically.</p>
                </div>
              </div>
              <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
                Automatic daily runs require the web app and a worker to stay alive at least periodically. On a laptop, keep the app and <code className="font-mono">npm run worker</code> running while it is awake. For unattended daily discovery and outreach, deploy to an always-on host (or call <code className="font-mono">/api/cron/daily</code> and <code className="font-mono">/api/cron/worker</code> on a schedule with the generated CRON_SECRET from <code className="font-mono">.aplify/secrets.json</code>).
              </p>
              {heartbeatStale ? (
                <div className="mt-3 flex items-start gap-2 rounded-xl border border-caution-100 bg-caution-50 px-3 py-2 text-xs leading-relaxed text-caution-700">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> Worker heartbeat is older than 5 minutes. Start `npm run worker` or ping `/api/cron/worker` to drain queued jobs.
                </div>
              ) : null}
            </Card>

            <div className="grid gap-5 xl:grid-cols-[1.3fr_1fr]">
              <Card title="Job queue" subtitle="Leases prevent double processing. Expired leases are recovered automatically; transient failures retry with exponential backoff.">
                <JobsTable jobs={data.jobs} busy={busy} onRetry={(jobId) => void act("retry_job", { jobId })} />
              </Card>
              <div className="space-y-5">
                <Card title="Cron runs" subtitle="Recorded per day and source; repeated pings update the existing day row.">
                  <div className="scroll-slim max-h-60 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-surface-muted text-[11px] text-ink-muted">
                        <tr><th className="px-2 py-2 font-medium">Day</th><th className="px-2 py-2 font-medium">Source</th><th className="px-2 py-2 font-medium">Status</th><th className="px-2 py-2 font-medium">When</th></tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {data.cronRuns.map((run) => (
                          <tr key={run.id}>
                            <td className="px-2 py-2 font-mono text-[11px] text-ink-soft">{run.day}</td>
                            <td className="px-2 py-2 text-ink-muted">{run.triggered_by ?? "—"}</td>
                            <td className="px-2 py-2"><Badge tone={toneFor(run.status)}>{run.status}</Badge></td>
                            <td className="px-2 py-2 text-ink-muted">{fmtDate(run.started_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {data.cronRuns.length === 0 ? <p className="px-2 py-3 text-xs text-ink-faint">No cron runs recorded.</p> : null}
                  </div>
                </Card>
                <Card title="Event log" subtitle="Newest first; old job events are pruned after 30 days.">
                  <div className="scroll-slim max-h-96 space-y-1 overflow-y-auto pr-1">
                    {data.jobEvents.map((event) => (
                      <div key={event.id} className="flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-muted">
                        <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", event.level === "error" ? "bg-danger-600" : event.level === "warn" ? "bg-caution-600" : "bg-accent-500")} />
                        <div className="min-w-0 flex-1">
                          <p className="text-[11px] leading-relaxed text-ink-soft">{event.message}</p>
                          <p className="mt-0.5 text-[10px] text-ink-faint">{fmtDate(event.created_at)} · {event.job_type ?? "system"}</p>
                        </div>
                      </div>
                    ))}
                    {data.jobEvents.length === 0 ? <p className="text-xs text-ink-faint">No events yet.</p> : null}
                  </div>
                </Card>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function JobsTable({ jobs, busy, onRetry }: { jobs: JobRow[]; busy: string | null; onRetry: (jobId: string) => void }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[960px] text-left text-xs">
        <thead className="bg-surface-muted text-[11px] text-ink-muted">
          <tr>
            {["Type", "Status", "Attempts", "Priority", "Created", "Run after", "Progress / last error", ""].map((header) => (
              <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {jobs.map((job) => (
            <tr key={job.id} className="align-top hover:bg-surface-muted">
              <td className="px-3 py-2.5">
                <p className="font-medium text-ink">{job.type}</p>
                <p className="mt-0.5 font-mono text-[10px] text-ink-faint">{job.id}</p>
              </td>
              <td className="px-3 py-2.5"><Badge tone={toneFor(job.status)}>{job.status}</Badge></td>
              <td className="px-3 py-2.5 text-ink-muted">{job.attempts}/{job.max_attempts}</td>
              <td className="px-3 py-2.5 text-ink-muted">{job.priority}</td>
              <td className="px-3 py-2.5 text-ink-muted">{fmtDate(job.created_at)}</td>
              <td className="px-3 py-2.5 text-ink-muted">{fmtDate(job.run_after)}</td>
              <td className="max-w-[300px] px-3 py-2.5">
                {job.progress ? <p className="line-clamp-2 break-words font-mono text-[10px] text-ink-muted">{job.progress}</p> : null}
                {job.last_error ? <p className="mt-0.5 line-clamp-2 break-words text-[10px] text-danger-700">{job.last_error}</p> : null}
                {!job.progress && !job.last_error ? <span className="text-ink-faint">—</span> : null}
              </td>
              <td className="px-3 py-2.5">
                {job.status === "failed" ? (
                  <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => onRetry(job.id)}>
                    Retry
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {jobs.length === 0 ? <p className="px-3 py-8 text-center text-xs text-ink-muted">No jobs yet. Trigger a pipeline step or ping the daily cron endpoint.</p> : null}
    </div>
  );
}

