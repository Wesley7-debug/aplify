"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bell,
  CheckCircle2,
  FileText,
  History,
  Home,
  Loader2,
  LogOut,
  Mail,
  Menu,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type { DashboardData } from "@/lib/workflow";
import type { AiCampaignPreview } from "@/lib/ai-campaigns";
import type { JobRow } from "@/lib/worker";
import { CRAWL_PLACES, CRAWL_TRADES } from "@/lib/crawler/config";
import { COUNTRIES, REGIONS } from "@/lib/discovery/catalog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Section =
  | "overview"
  | "discovery"
  | "leads"
  | "verification"
  | "ai_campaigns"
  | "gmail"
  | "history"
  | "health"
  | "campaigns";

const NAV_GROUPS: Array<{ label: string; items: Array<{ id: Section; label: string; icon: typeof Home }> }> = [
  {
    label: "Workspace",
    items: [
      { id: "overview", label: "Overview", icon: Home },
      { id: "discovery", label: "Discovery", icon: Search },
      { id: "leads", label: "Qualified Leads", icon: Users },
      { id: "verification", label: "Verification", icon: ShieldCheck },
      { id: "ai_campaigns", label: "AI Campaigns", icon: Sparkles },
    ],
  },
  {
    label: "Operations",
    items: [
      { id: "gmail", label: "Gmail Settings", icon: Mail },
      { id: "history", label: "Outreach History", icon: History },
      { id: "health", label: "System Health", icon: Activity },
    ],
  },
  {
    label: "Advanced",
    items: [{ id: "campaigns", label: "Manual Campaigns", icon: FileText }],
  },
];

const NAV = NAV_GROUPS.flatMap((group) => group.items);
const ALL_COUNTRIES = COUNTRIES.map((country) => country.name);
const LIST_SETTING_KEYS = new Set(["discovery_regions", "discovery_country_codes", "discovery_industries"]);

const SETTING_KEYS = [
  "daily_send_limit",
  "max_daily_send_limit",
  "send_ramp_enabled",
  "ramp_current_limit",
  "send_delay_ms",
  "hourly_send_limit",
  "max_emails_per_prospect",
  "sending_enabled",
  "discovery_enabled",
  "deliverability_guard_enabled",
  "verification_concurrency",
  "verification_smtp_enabled",
  "verification_smtp_timeout_ms",
  "verification_max_attempts",
  "verification_expiry_days",
  "discovery_max_records",
  "discovery_query_budget",
  "qualification_mode",
  "qualification_min_score",
  "prospect_target",
  "discovery_regions",
  "discovery_country_codes",
  "discovery_industries",
  "automation_cycle_hours",
  "automation_window_minutes",
  "campaign_daily_queue_target",
  "bounce_pause_threshold",
  "bounce_min_sample",
  "retention_days",
  "sender_name",
] as const;

const JOB_ACTIONS: Array<{ type: string; label: string; help: string }> = [
  { type: "automation_cycle", label: "Run automation cycle now", help: "Idempotent 12h cycle: discovery, enrichment, verification, campaigns, send, sync, cleanup" },
  { type: "discovery", label: "Discover businesses", help: "Configured regions/countries/industries via OSM (+ optional local Overture slice)" },
  { type: "website_enrichment", label: "Research contact pages", help: "Robots-aware official website contact research for public business emails" },
  { type: "website_qualification", label: "Qualify websites", help: "Check source websites before emails can qualify" },
  { type: "verification", label: "Verify emails", help: "DNS/MX + SMTP or configured provider; explicit status and expiry" },
  { type: "lead_reverification", label: "Re-verify stale leads", help: "Refresh verification metadata before stale leads are used" },
  { type: "deliverability_check", label: "Check sender deliverability", help: "Inspect SPF/DKIM/DMARC and pause on elevated risk" },
  { type: "campaign_generation", label: "Generate messages", help: "Turn verified qualified prospects into scheduled messages" },
  { type: "gmail_send", label: "Send due now", help: "Conservative paced sending within today's/hourly limits" },
  { type: "gmail_sync", label: "Sync replies & bounces", help: "Read Gmail inbox, classify replies, honor opt-outs" },
  { type: "cleanup", label: "Run retention cleanup", help: "Delete expired staging data; never delete sent mail, replies, opt-outs or audit records" },
  { type: "daily_workflow", label: "Run legacy daily workflow", help: "Idempotent parent job for today's original pipeline" },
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
  qualificationMode: string;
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
  if (["pending", "queued", "retry", "sending", "running", "unverified", "unconfirmed", "skipped", "replied"].includes(value)) {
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
    qualificationMode: initialData?.settings.qualification_mode === "any_legitimate" ? "any_legitimate" : "no_website",
  });
  const [suppressionForm, setSuppressionForm] = useState({ email: "", reason: "manual", note: "" });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [bulkForm, setBulkForm] = useState({
    country: "Nigeria",
    city: "",
    industry: "",
    target: "20000",
    source: "auto",
  });
  const [aiForm, setAiForm] = useState(() => {
    const ai = initialData?.aiCampaigns;
    return {
      provider: ai?.status.provider === "template" ? "template" : "gemini",
      model: ai?.status.model || "gemini-2.5-flash",
      apiKey: "",
      autopilot: ai?.autopilot ?? false,
      targetCountry: ai?.target.country || "Nigeria",
      targetCity: ai?.target.city ?? "",
      targetIndustry: ai?.target.industry || "Restaurants",
      notes: ai?.notes ?? "",
      campaignGoal: initialData?.settings.ai_campaign_goal ?? "",
      campaignConstraints: initialData?.settings.ai_campaign_constraints ?? "",
    };
  });
  const [preview, setPreview] = useState<AiCampaignPreview | null>(null);
  const [showPreview, setShowPreview] = useState(false);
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
        if (
          action.startsWith("trigger_") ||
          action.startsWith("start_") ||
          action.startsWith("approve_") ||
          action.startsWith("generate_") ||
          action.startsWith("regenerate_") ||
          action.startsWith("save_ai") ||
          action.startsWith("set_ai") ||
          action.endsWith("_job") ||
          action === "run_worker"
        ) {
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

  const listSettingText = (key: string): string => {
    if (key in settingsEdits) return settingsEdits[key] ?? "";
    const raw = data?.settings[key] ?? "";
    if (!raw) return "";
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String).join(", ");
    } catch {
      // Stored as plain comma-separated text already.
    }
    return raw;
  };

  const handleSaveSettings = async () => {
    const settings: Record<string, string> = {};
    for (const key of SETTING_KEYS) {
      if (LIST_SETTING_KEYS.has(key)) {
        const value = listSettingText(key).trim();
        if (!value) continue;
        settings[key] = value;
      } else {
        settings[key] = settingsEdits[key] ?? data?.settings[key] ?? "";
      }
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
      qualificationMode: campaignForm.qualificationMode,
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

  const handleStartBulk = async () => {
    const payload = await act("start_bulk_discovery", {
      country: bulkForm.country,
      city: bulkForm.city || undefined,
      industry: bulkForm.industry || undefined,
      target: Number(bulkForm.target || 20000),
      source: bulkForm.source,
    });
    if (payload) {
      const deduped = Boolean(payload.deduped);
      notify({
        kind: "ok",
        message: deduped
          ? "A bulk discovery run is already active. Resume, pause or cancel it below."
          : "Bulk discovery queued. The worker will ingest in persistent batches; verification can run alongside.",
      });
    }
  };

  const handleJobAction = async (action: "pause_job" | "resume_job" | "cancel_job", jobId: string) => {
    const payload = await act(action, { jobId });
    if (payload) {
      notify({
        kind: "ok",
        message:
          action === "pause_job"
            ? "Job paused. Progress is saved."
            : action === "resume_job"
              ? "Job resumed and queued."
              : "Job cancelled.",
      });
    }
  };

  const handleSaveAiSettings = async () => {
    const payload = await act("save_ai_settings", {
      provider: aiForm.provider,
      model: aiForm.model,
      apiKey: aiForm.apiKey.trim() || undefined,
      autopilot: aiForm.autopilot,
      targetCountry: aiForm.targetCountry,
      targetCity: aiForm.targetCity,
      targetIndustry: aiForm.targetIndustry,
      notes: aiForm.notes,
      campaignGoal: aiForm.campaignGoal,
      campaignConstraints: aiForm.campaignConstraints,
    });
    if (payload) {
      setAiForm((prev) => ({ ...prev, apiKey: "" }));
      const approved = Boolean(payload.approvedTodayDraft);
      notify({
        kind: "ok",
        message: `AI settings saved.${aiForm.autopilot ? " Autopilot is on; today's campaign will be generated and activated." : " Manual approval mode is on."}${approved ? " Today's draft was approved for autopilot." : ""}`,
      });
    }
  };

  const handleToggleAutopilot = async () => {
    const next = !(data?.aiCampaigns.autopilot ?? false);
    const payload = await act("save_ai_settings", { autopilot: next });
    if (payload) {
      setAiForm((prev) => ({ ...prev, autopilot: next }));
      notify({
        kind: "ok",
        message: next
          ? "Autopilot enabled. Daily campaigns generate and start sending automatically within the limits."
          : "Autopilot disabled. New daily campaigns will wait for approval.",
      });
    }
  };

  const handleGenerateAi = async () => {
    const payload = await act("generate_ai_campaign");
    if (payload) {
      const warning = typeof payload.warning === "string" ? payload.warning : null;
      const created = Boolean(payload.created);
      notify({
        kind: "ok",
        message: created
          ? `Today's AI campaign was generated${payload.autopilot ? " and activated" : " as a draft for approval"}.${warning ? ` ${warning}` : ""}`
          : `Today's campaign for this target already exists (no duplicate was created).${warning ? ` ${warning}` : ""}`,
      });
    }
  };

  const handlePreviewAi = async (campaignId?: string) => {
    const payload = await act("preview_ai_campaign", campaignId ? { campaignId } : {});
    if (payload?.preview) {
      setPreview(payload.preview as AiCampaignPreview);
      setShowPreview(true);
    }
  };

  const handleApproveAi = async (campaignId: string) => {
    const payload = await act("approve_ai_campaign", { campaignId });
    if (payload) notify({ kind: "ok", message: "Campaign approved and queued for personalized message generation." });
  };

  const handleAiStatus = async (campaignId: string, status: "active" | "paused") => {
    const payload = await act("set_ai_campaign_status", { campaignId, status });
    if (payload) {
      notify({
        kind: "ok",
        message:
          status === "active"
            ? "Campaign sending started. The existing send worker will pace messages within today's limits."
            : "Campaign sending paused. Queued messages remain saved.",
      });
    }
  };

  const handleRegenerateAi = async (campaignId: string) => {
    const payload = await act("regenerate_ai_campaign", { campaignId });
    if (payload) {
      const warning = typeof payload.warning === "string" ? payload.warning : null;
      setShowPreview(false);
      setPreview(null);
      notify({ kind: "ok", message: `Template regenerated. Unsent queued messages will use the new copy.${warning ? ` ${warning}` : ""}` });
    }
  };

  const handleClearAiKey = async () => {
    const payload = await act("save_ai_settings", { clearApiKey: true });
    if (payload) notify({ kind: "ok", message: "Saved Gemini API key removed. Campaigns fall back to the reusable template." });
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
  const activeBulk = data.discovery.activeRun;
  const bulkPct = activeBulk ? Math.min(100, Math.round((activeBulk.discovered / Math.max(1, activeBulk.target)) * 100)) : 0;
  const bulkCities = CRAWL_PLACES.filter((place) => place.country === bulkForm.country);
  const aiData = data.aiCampaigns;
  const todayAi = aiData.todayCampaign;
  const previewToShow = preview ?? aiData.preview;
  const manualCampaigns = data.campaigns.filter((campaign) => campaign.kind !== "ai");

  return (
    <div className="min-h-screen">
      {sidebarOpen ? (
        <button
          type="button"
          aria-label="Close navigation"
          className="fixed inset-0 z-30 bg-ink/30 backdrop-blur-[1px] lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      ) : null}

      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] flex-col border-r border-line bg-surface shadow-overlay transition-transform duration-200 lg:translate-x-0 lg:shadow-none",
          sidebarOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-4">
          <div className="flex items-center gap-3">
            <div className="grid size-9 place-items-center rounded-xl bg-accent-700 text-sm font-bold text-white">A</div>
            <div>
              <p className="text-sm font-semibold tracking-tight text-ink">Aplify</p>
              <p className="text-[11px] text-ink-faint">Private automated prospecting</p>
            </div>
          </div>
          <button
            type="button"
            className="grid size-8 place-items-center rounded-lg text-ink-muted hover:bg-surface-sunken lg:hidden"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close navigation"
          >
            <X className="size-4" />
          </button>
        </div>

        <nav className="scroll-slim flex-1 space-y-5 overflow-y-auto px-3 py-4">
          {NAV_GROUPS.map((group) => (
            <div key={group.label}>
              <p className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">{group.label}</p>
              <div className="space-y-0.5">
                {group.items.map((item) => {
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
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        setSection(item.id);
                        setSidebarOpen(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs font-medium transition-colors",
                        active ? "bg-accent-700 text-white shadow-card" : "text-ink-soft hover:bg-surface-sunken hover:text-ink",
                      )}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {badge !== null && badge > 0 ? (
                        <span
                          className={cn(
                            "rounded-full px-1.5 py-0.5 text-[10px]",
                            active ? "bg-white/20 text-white" : "bg-surface-sunken text-ink-muted",
                          )}
                        >
                          {badge.toLocaleString()}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="space-y-2 border-t border-line px-4 py-4">
          <div className="flex items-center justify-between gap-2">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium",
                paused ? "border-danger-100 bg-danger-50 text-danger-700" : "border-positive-100 bg-positive-50 text-positive-700",
              )}
            >
              <span className={cn("size-1.5 rounded-full", paused ? "bg-danger-600" : "bg-positive-600")} />
              {paused ? "Automation paused" : "Automation active"}
            </span>
          </div>
          <p className="text-[10px] leading-relaxed text-ink-faint">
            Worker {fmtRelative(automation.workerHeartbeatAt)} · {data.database.kind === "remote" ? "Turso" : "Local SQLite"}
          </p>
          <form action="/api/admin/logout" method="post">
            <Button type="submit" size="sm" variant="ghost" className="w-full justify-start" icon={<LogOut className="size-3.5" />}>
              Sign out
            </Button>
          </form>
        </div>
      </aside>

      <div className="min-h-screen lg:pl-72">
        <header className="sticky top-0 z-20 border-b border-line bg-surface/95 backdrop-blur">
          <div className="flex items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-surface text-ink-soft hover:bg-surface-sunken lg:hidden"
                onClick={() => setSidebarOpen(true)}
                aria-label="Open navigation"
              >
                <Menu className="size-4" />
              </button>
              <div className="min-w-0">
                <h1 className="truncate text-base font-semibold tracking-tight text-ink">
                  {NAV.find((item) => item.id === section)?.label ?? "Dashboard"}
                </h1>
                <p className="hidden text-[11px] text-ink-faint sm:block">Private automated prospecting workspace</p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <span
                className={cn(
                  "hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium sm:inline-flex",
                  paused ? "border-danger-100 bg-danger-50 text-danger-700" : "border-positive-100 bg-positive-50 text-positive-700",
                )}
              >
                <span className={cn("size-1.5 rounded-full", paused ? "bg-danger-600" : "bg-positive-600")} />
                {paused ? "Paused" : "Active"}
              </span>
              <Button size="sm" variant="ghost" onClick={() => void refresh()} loading={refreshing} icon={<RefreshCw className="size-3.5" />}>
                <span className="hidden sm:inline">Refresh</span>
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
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-[1500px] px-4 py-5 sm:px-6 lg:py-7">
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

        {section === "overview" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat
                label="Sendable qualified"
                value={`${data.prospects.qualified.toLocaleString()} / ${data.prospects.target.toLocaleString()}`}
                hint={`${data.prospects.verifiedValid.toLocaleString()} provider/reply confirmed · ${(counts.leads.byEmailStatus.unconfirmed ?? 0).toLocaleString()} unconfirmed and sendable · ${data.prospects.remaining.toLocaleString()} verified target remaining${data.prospects.milestoneReached ? ` · milestone ${fmtDate(data.prospects.milestoneReachedAt)}` : ""}`}
              />
              <Stat label="Discovery & staging" value={counts.businesses.active} hint={`${counts.businesses.unverified.toLocaleString()} awaiting website check · ${counts.businesses.noWebsite.toLocaleString()} no-website · mode ${data.scheduler.qualificationMode === "any_legitimate" ? "any legitimate" : "no website"}`} />
              <Stat label="Verification progress" value={`${counts.queue.qualified.toLocaleString()} / ${counts.queue.total.toLocaleString()}`} hint={`${counts.queue.pending.toLocaleString()} pending · ${counts.queue.rejected.toLocaleString()} rejected · expiry ${data.settings.verification_expiry_days ?? "30"}d`} />
              <Stat label="Sent today" value={`${automation.allowance.sentToday} / ${sendLimit}`} hint={`${automation.allowance.remainingToday} remaining today · hourly cap ${data.settings.hourly_send_limit ?? "5"}${automation.allowance.rampEnabled ? ` · ramp ${automation.allowance.rampCurrentLimit}/day` : ""} · ${counts.outreach.replied} replies · ${counts.outreach.bounced} bounces`} />
            </div>

            <div className="grid gap-5 xl:grid-cols-[1.1fr_1fr]">
              <Card
                title="Automation cycle & prospect target"
                subtitle="Durable bounded cycle jobs are persisted and idempotent per UTC cycle. Discovery and sending can be toggled independently without removing existing data."
                action={<Badge tone={toneFor(data.scheduler.lastCycleStatus ?? "pending")}>{data.scheduler.lastCycleStatus ?? "not run"}</Badge>}
              >
                <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                  <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                    <p className="text-[10px] uppercase text-ink-faint">Next cycle</p>
                    <p className="mt-0.5 font-medium text-ink">{fmtDate(data.scheduler.nextRunAt)}</p>
                  </div>
                  <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                    <p className="text-[10px] uppercase text-ink-faint">Cadence / window</p>
                    <p className="mt-0.5 font-medium text-ink">{data.scheduler.cycleHours}h / {data.scheduler.windowMinutes}m</p>
                  </div>
                  <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                    <p className="text-[10px] uppercase text-ink-faint">Last success</p>
                    <p className="mt-0.5 font-medium text-ink">{fmtDate(data.scheduler.lastSuccessAt)}</p>
                  </div>
                  <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                    <p className="text-[10px] uppercase text-ink-faint">Consecutive failures</p>
                    <p className={cn("mt-0.5 font-medium", data.scheduler.consecutiveFailures > 0 ? "text-danger-700" : "text-ink")}>{data.scheduler.consecutiveFailures}</p>
                  </div>
                </div>
                <div className="mt-3">
                  <div className="mb-1 flex items-baseline justify-between text-[11px] text-ink-muted">
                    <span>Prospect milestone progress</span>
                    <span className="font-medium text-ink">{data.prospects.qualified.toLocaleString()} / {data.prospects.target.toLocaleString()}</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-surface-sunken">
                    <div className="h-full rounded-full bg-accent-600 transition-all" style={{ width: `${Math.min(100, Math.round((data.prospects.qualified / Math.max(1, data.prospects.target)) * 100))}%` }} />
                  </div>
                  {data.prospects.milestoneReached ? (
                    <p className="mt-2 text-[11px] leading-relaxed text-positive-700">Milestone reached with real qualified rows. Discovery and replacement batches continue.</p>
                  ) : (
                    <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">Target is not reported as reached until {data.prospects.target.toLocaleString()} unique qualified rows actually exist.</p>
                  )}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={data.scheduler.discoveryEnabled ? "secondary" : "primary"}
                    loading={busy === "save_settings"}
                    onClick={async () => {
                      const result = await act("save_settings", { settings: { discovery_enabled: data.scheduler.discoveryEnabled ? "false" : "true" } });
                      if (result) notify({ kind: "ok", message: `Discovery ${data.scheduler.discoveryEnabled ? "disabled" : "enabled"}.` });
                    }}
                  >
                    {data.scheduler.discoveryEnabled ? "Disable discovery" : "Enable discovery"}
                  </Button>
                  <Button
                    size="sm"
                    variant={data.scheduler.sendingEnabled ? "secondary" : "primary"}
                    loading={busy === "save_settings"}
                    onClick={async () => {
                      const result = await act("save_settings", { settings: { sending_enabled: data.scheduler.sendingEnabled ? "false" : "true" } });
                      if (result) notify({ kind: "ok", message: `Sending ${data.scheduler.sendingEnabled ? "disabled" : "enabled"}.` });
                    }}
                  >
                    {data.scheduler.sendingEnabled ? "Disable sending" : "Enable sending"}
                  </Button>
                  <span className="text-[11px] text-ink-faint">Discovery {data.scheduler.discoveryEnabled ? "on" : "off"} · sending {data.scheduler.sendingEnabled ? "on" : "off"}</span>
                </div>
              </Card>

              <Card
                title="Notifications"
                subtitle="Only meaningful events: qualified replies, deliverability pauses, critical failures, Gmail auth issues and milestones."
                action={
                  data.unreadNotifications > 0 ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={busy === "mark_notifications_read"}
                      onClick={async () => {
                        const result = await act("mark_notifications_read");
                        if (result) notify({ kind: "ok", message: "Notifications marked read." });
                      }}
                    >
                      <Bell className="size-3.5" /> Mark all read ({data.unreadNotifications})
                    </Button>
                  ) : (
                    <Badge>all read</Badge>
                  )
                }
              >
                <div className="scroll-slim max-h-52 space-y-1.5 overflow-y-auto pr-1">
                  {data.notifications.length === 0 ? <p className="text-xs text-ink-faint">No notifications yet.</p> : null}
                  {data.notifications.map((notification) => (
                    <div key={notification.id} className={cn("rounded-lg border px-3 py-2", notification.read_at ? "border-line bg-surface-muted" : "border-caution-100 bg-caution-50")}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-ink">{notification.title}</p>
                        <Badge tone={toneFor(notification.level)}>{notification.type.replaceAll("_", " ")}</Badge>
                      </div>
                      <p className="mt-1 break-words text-[11px] leading-relaxed text-ink-soft">{notification.message}</p>
                      <p className="mt-1 text-[10px] text-ink-faint">{fmtRelative(notification.created_at)}</p>
                    </div>
                  ))}
                </div>
              </Card>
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

            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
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
                <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">Next cycle: {fmtDate(data.scheduler.nextRunAt)} · jobs {data.jobSummary.pending} pending / {data.jobSummary.failed} failed</p>
                <Button className="mt-2" size="sm" variant="ghost" onClick={() => setSection("health")}>System health</Button>
              </Card>
              <Card title="Deliverability & sender auth">
                <div className="flex items-center justify-between gap-2">
                  <Badge tone={data.deliverability.risk === "high" ? toneFor("error") : data.deliverability.risk === "medium" ? toneFor("pending") : toneFor(data.deliverability.risk === "low" ? "active" : "unknown")}>
                    risk: {data.deliverability.risk}
                  </Badge>
                  <span className="text-[11px] text-ink-faint">{data.deliverability.guardEnabled ? "guard on" : "guard off"}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                  <Badge tone={data.deliverability.spf === "present" ? toneFor("active") : toneFor("pending")}>SPF {data.deliverability.spf}</Badge>
                  <Badge tone={data.deliverability.dkim === "present" ? toneFor("active") : toneFor("pending")}>DKIM {data.deliverability.dkim}</Badge>
                  <Badge tone={data.deliverability.dmarc === "present" ? toneFor("active") : toneFor("pending")}>DMARC {data.deliverability.dmarc}</Badge>
                </div>
                <p className="mt-2 break-words font-mono text-[10px] text-ink-faint">{data.deliverability.domain ?? "Connect Gmail to check sender domain"}</p>
                <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">{data.deliverability.summary || "No sender authentication check has run yet."}</p>
                <p className="mt-1 text-[10px] text-ink-faint">Last check {fmtDate(data.deliverability.lastCheckAt)}</p>
                <Button
                  className="mt-2"
                  size="sm"
                  variant="ghost"
                  loading={busy === "trigger_job"}
                  onClick={async () => {
                    const result = await act("trigger_job", { type: "deliverability_check" });
                    if (result) notify({ kind: "ok", message: "Deliverability check queued." });
                  }}
                >
                  Run deliverability check
                </Button>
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
              <JobsTable
                jobs={data.jobs.slice(0, 12)}
                busy={busy}
                onRetry={(jobId) => void act("retry_job", { jobId })}
                onAction={(action, jobId) => void handleJobAction(action, jobId)}
              />
            </Card>
          </div>
        ) : null}

        {section === "discovery" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Total discovered" value={data.discovery.totalDiscovered.toLocaleString()} hint="Cumulative new businesses stored from public sources" />
              <Stat label="Staging businesses" value={counts.businesses.active.toLocaleString()} hint={`${counts.businesses.unverified.toLocaleString()} awaiting website check · ${counts.businesses.noWebsite.toLocaleString()} no-website`} />
              <Stat label="Unconfirmed / confirmed" value={`${(counts.leads.byEmailStatus.unconfirmed ?? 0).toLocaleString()} / ${data.prospects.verifiedValid.toLocaleString()}`} hint={`${counts.leads.total.toLocaleString()} lead rows · unconfirmed leads can enter outreach · mode ${data.scheduler.qualificationMode === "any_legitimate" ? "any legitimate" : "no website"}`} />
              <Stat label="Rejected (cumulative)" value={counts.queue.rejected.toLocaleString()} hint="Rejected email/contact data purged; reason summaries kept" />
            </div>

            <Card
              title="Qualification, regions & verification rules"
              subtitle="Configure worldwide discovery filters and qualification policy. These settings drive scheduled discovery/verification and AI campaigns; manual campaigns can override the qualification mode."
            >
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <Field label="Qualification mode" hint="Strict mode excludes businesses with reachable websites.">
                  <select className={INPUT} value={settingsValue("qualification_mode") || "no_website"} onChange={(event) => setSettingField("qualification_mode", event.target.value)}>
                    <option value="no_website">No official website only</option>
                    <option value="any_legitimate">Any legitimate business with verified public email</option>
                  </select>
                </Field>
                <Field label="Prospect target" hint="Milestone notification fires only when this many real qualified rows exist.">
                  <input className={INPUT} type="number" min={1} max={1000000} value={settingsValue("prospect_target")} onChange={(event) => setSettingField("prospect_target", event.target.value)} />
                </Field>
                <Field label="Minimum qualification score" hint="0–100. Applied to qualification scoring metadata.">
                  <input className={INPUT} type="number" min={0} max={100} value={settingsValue("qualification_min_score")} onChange={(event) => setSettingField("qualification_min_score", event.target.value)} />
                </Field>
                <Field label="Verification expiry (days)" hint="Leads are re-verified after this period and before sending.">
                  <input className={INPUT} type="number" min={1} max={180} value={settingsValue("verification_expiry_days")} onChange={(event) => setSettingField("verification_expiry_days", event.target.value)} />
                </Field>
                <div className="sm:col-span-2">
                  <Field label="Regions" hint={`Comma-separated: ${REGIONS.join(", ")}.`}>
                    <input className={INPUT} value={listSettingText("discovery_regions")} onChange={(event) => setSettingField("discovery_regions", event.target.value)} placeholder="Africa, Europe, North America, South America, Asia, Oceania" />
                  </Field>
                </div>
                <Field label="Country codes" hint="Comma-separated ISO codes, e.g. NG, US, GB, DE, KE. Intersected with selected regions.">
                  <input className={INPUT} value={listSettingText("discovery_country_codes")} onChange={(event) => setSettingField("discovery_country_codes", event.target.value)} placeholder="NG, US, GB" />
                </Field>
                <Field label="Industries / categories" hint="Comma-separated commercial categories or search terms.">
                  <input className={INPUT} value={listSettingText("discovery_industries")} onChange={(event) => setSettingField("discovery_industries", event.target.value)} placeholder="plumber, restaurant, dentist, law firm" />
                </Field>
                <Field label="Automation cycle (hours)" hint="Cycle bucket size; 12 gives two cycles per UTC day.">
                  <input className={INPUT} type="number" min={1} max={24} value={settingsValue("automation_cycle_hours")} onChange={(event) => setSettingField("automation_cycle_hours", event.target.value)} />
                </Field>
                <Field label="Cycle operating window (minutes)" hint="Bounded work window per cycle (10–180).">
                  <input className={INPUT} type="number" min={10} max={180} value={settingsValue("automation_window_minutes")} onChange={(event) => setSettingField("automation_window_minutes", event.target.value)} />
                </Field>
                <div className="flex flex-col justify-center gap-2 rounded-xl border border-line bg-surface-muted p-3 sm:col-span-2">
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("discovery_enabled") !== "false"} onChange={(event) => setSettingField("discovery_enabled", event.target.checked ? "true" : "false")} />
                    Discovery enabled (scheduled discovery and enrichment)
                  </label>
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("sending_enabled") !== "false"} onChange={(event) => setSettingField("sending_enabled", event.target.checked ? "true" : "false")} />
                    Sending enabled (Gmail queue worker still enforces limits, pause and guard)
                  </label>
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("deliverability_guard_enabled") !== "false"} onChange={(event) => setSettingField("deliverability_guard_enabled", event.target.checked ? "true" : "false")} />
                    Deliverability guard (block sending when sender auth risk is high)
                  </label>
                </div>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <Button variant="primary" loading={busy === "save_settings"} onClick={() => void handleSaveSettings()} icon={<Save className="size-3.5" />}>
                  Save discovery & qualification settings
                </Button>
                <Button
                  variant="secondary"
                  loading={busy === "trigger_job"}
                  onClick={async () => {
                    const result = await act("trigger_job", { type: "automation_cycle" });
                    if (result) notify({ kind: "ok", message: `Automation cycle queued${result.cycleKey ? ` (${String(result.cycleKey)})` : ""}.` });
                  }}
                  icon={<Play className="size-3.5" />}
                >
                  Run automation cycle now
                </Button>
                <Button
                  variant="secondary"
                  loading={busy === "trigger_job"}
                  onClick={async () => {
                    const result = await act("trigger_job", { type: "website_enrichment" });
                    if (result) notify({ kind: "ok", message: "Contact-page enrichment queued." });
                  }}
                >
                  Research contact pages
                </Button>
                {settingsDirty ? <span className="text-[11px] text-caution-700">Unsaved changes</span> : null}
              </div>
            </Card>

            <div className="grid gap-5 xl:grid-cols-[1fr_1fr]">
              <Card
                title="Bulk discovery"
                subtitle="Persistent background job. Overture Maps local data is preferred when present; OpenStreetMap Overpass is used for selected cities or as a fallback. Target counts never guarantee results — the run stops when the source is exhausted."
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Country">
                    <select
                      className={INPUT}
                      value={bulkForm.country}
                      onChange={(event) => setBulkForm((prev) => ({ ...prev, country: event.target.value, city: "" }))}
                    >
                      {ALL_COUNTRIES.map((country) => (
                        <option key={country} value={country}>{country}</option>
                      ))}
                    </select>
                  </Field>
                  <Field label="City / locality" hint="Leave blank for the whole country. Overture accepts any locality; OSM uses supported cities.">
                    <input
                      className={INPUT}
                      list="discovery-city-options"
                      value={bulkForm.city}
                      onChange={(event) => setBulkForm((prev) => ({ ...prev, city: event.target.value }))}
                      placeholder="All cities"
                    />
                    <datalist id="discovery-city-options">
                      {bulkCities.map((place) => (
                        <option key={place.name} value={place.city} />
                      ))}
                    </datalist>
                  </Field>
                  <Field label="Industry" hint="Mapped to source categories/tags. Leave blank for all commercial categories.">
                    <select
                      className={INPUT}
                      value={bulkForm.industry}
                      onChange={(event) => setBulkForm((prev) => ({ ...prev, industry: event.target.value }))}
                    >
                      <option value="">All commercial industries</option>
                      {CRAWL_TRADES.map((trade) => (
                        <option key={trade} value={trade}>{trade}</option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Target businesses" hint="e.g. 20,000 over time. Processing happens in batches, not during app start.">
                    <input
                      className={INPUT}
                      type="number"
                      min={1}
                      max={250000}
                      step={1000}
                      value={bulkForm.target}
                      onChange={(event) => setBulkForm((prev) => ({ ...prev, target: event.target.value }))}
                    />
                  </Field>
                  <Field label="Source" hint="Auto uses Overture if local parquet files exist, otherwise OSM.">
                    <select
                      className={INPUT}
                      value={bulkForm.source}
                      onChange={(event) => setBulkForm((prev) => ({ ...prev, source: event.target.value }))}
                    >
                      <option value="auto">Auto (Overture → OSM fallback)</option>
                      <option value="overture">Overture Maps local dataset</option>
                      <option value="osm">OpenStreetMap Overpass</option>
                    </select>
                  </Field>
                </div>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    loading={busy === "start_bulk_discovery"}
                    disabled={Boolean(activeBulk) || busy !== null}
                    onClick={() => void handleStartBulk()}
                    icon={<Search className="size-3.5" />}
                  >
                    Start bulk discovery
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === "trigger_job"}
                    disabled={busy !== null}
                    onClick={async () => {
                      const result = await act("trigger_job", { type: "website_qualification" });
                      if (result) notify({ kind: "ok", message: "Website qualification queued." });
                    }}
                    icon={<ShieldCheck className="size-3.5" />}
                  >
                    Qualify websites
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === "trigger_job"}
                    disabled={busy !== null}
                    onClick={async () => {
                      const result = await act("trigger_job", { type: "verification" });
                      if (result) notify({ kind: "ok", message: "Email verification queued or resumed." });
                    }}
                    icon={<CheckCircle2 className="size-3.5" />}
                  >
                    Start / resume verification
                  </Button>
                </div>
                <p className="mt-3 text-[11px] leading-relaxed text-ink-faint">
                  Discovered records enter staging only. Emails must pass Stage 1 and Stage 2 before entering Qualified Leads; rejected addresses are purged. Website qualification and email verification run independently, and all jobs pause/resume safely.
                </p>
              </Card>

              <Card
                title="Active bulk run"
                subtitle="Progress is saved in the database; pausing or restarting the worker resumes from the saved cursor."
                action={activeBulk ? <Badge tone={toneFor(activeBulk.status)}>{activeBulk.status}</Badge> : undefined}
              >
                {activeBulk ? (
                  <div>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-ink">
                          {activeBulk.industry || "All commercial industries"} · {activeBulk.city || activeBulk.country}
                        </p>
                        <p className="mt-0.5 text-[11px] text-ink-faint">
                          {activeBulk.country} {activeBulk.city ? `· ${activeBulk.city}` : ""} · source {activeBulk.source} · run {activeBulk.id}
                        </p>
                      </div>
                      <span className="text-xs font-medium text-ink">{activeBulk.discovered.toLocaleString()} / {activeBulk.target.toLocaleString()}</span>
                    </div>
                    <div className="mt-3 h-2.5 overflow-hidden rounded-full bg-surface-sunken">
                      <div className="h-full rounded-full bg-accent-600 transition-all" style={{ width: `${bulkPct}%` }} />
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                      <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                        <p className="text-[10px] uppercase text-ink-faint">Processed</p>
                        <p className="mt-0.5 font-semibold text-ink">{activeBulk.discovered.toLocaleString()}</p>
                      </div>
                      <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                        <p className="text-[10px] uppercase text-ink-faint">New unique</p>
                        <p className="mt-0.5 font-semibold text-ink">{activeBulk.new_businesses.toLocaleString()}</p>
                      </div>
                      <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                        <p className="text-[10px] uppercase text-ink-faint">Emails staged</p>
                        <p className="mt-0.5 font-semibold text-ink">{activeBulk.emails_staged.toLocaleString()}</p>
                      </div>
                      <div className="rounded-xl border border-line bg-surface-muted p-2.5">
                        <p className="text-[10px] uppercase text-ink-faint">Queries / errors</p>
                        <p className="mt-0.5 font-semibold text-ink">{activeBulk.queries.toLocaleString()} / {activeBulk.errors.toLocaleString()}</p>
                      </div>
                    </div>
                    {activeBulk.last_error ? (
                      <p className="mt-3 break-words rounded-lg border border-danger-100 bg-danger-50 px-3 py-2 text-[11px] leading-relaxed text-danger-700">{activeBulk.last_error}</p>
                    ) : null}
                    <div className="mt-4 flex flex-wrap gap-2">
                      {activeBulk.status === "paused" ? (
                        <Button
                          size="sm"
                          variant="primary"
                          loading={busy === "resume_job"}
                          disabled={!activeBulk.job_id || busy !== null}
                          onClick={() => activeBulk.job_id && void handleJobAction("resume_job", activeBulk.job_id)}
                          icon={<Play className="size-3.5" />}
                        >
                          Resume
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={busy === "pause_job"}
                          disabled={!activeBulk.job_id || busy !== null}
                          onClick={() => activeBulk.job_id && void handleJobAction("pause_job", activeBulk.job_id)}
                          icon={<Pause className="size-3.5" />}
                        >
                          Pause
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={busy === "cancel_job"}
                        disabled={!activeBulk.job_id || busy !== null}
                        onClick={() => activeBulk.job_id && void handleJobAction("cancel_job", activeBulk.job_id)}
                        icon={<X className="size-3.5" />}
                      >
                        Cancel run
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-line bg-surface-muted p-5 text-center">
                    <Search className="mx-auto size-5 text-ink-faint" />
                    <p className="mt-2 text-xs font-medium text-ink-soft">No active bulk discovery run</p>
                    <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">
                      Choose a country, optional city/industry and target on the left. The standalone worker processes batches in the background. You can start verification independently once candidates exist.
                    </p>
                  </div>
                )}
              </Card>
            </div>

            <div className="grid gap-5 xl:grid-cols-[1fr_1.35fr]">
              <Card title="Discovered by market" subtitle="Staging businesses plus current qualified leads. Duplicate identities and previously rejected records may reduce unique totals.">
                <div className="space-y-3">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-surface-muted text-[11px] text-ink-muted">
                        <tr>
                          <th className="px-3 py-2 font-medium">Country</th>
                          <th className="px-3 py-2 font-medium">Staging</th>
                          <th className="px-3 py-2 font-medium">Qualified leads</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {data.discovery.byCountry.map((row) => (
                          <tr key={row.country}>
                            <td className="px-3 py-2 font-medium text-ink">{row.country}</td>
                            <td className="px-3 py-2 text-ink-muted">{row.businesses.toLocaleString()}</td>
                            <td className="px-3 py-2 text-ink-muted">{row.leads.toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {data.discovery.byCountry.length === 0 ? <p className="px-3 py-5 text-center text-xs text-ink-muted">No businesses discovered yet.</p> : null}
                  </div>
                  {data.discovery.byIndustry.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {data.discovery.byIndustry.map((row) => (
                        <Badge key={row.tradeKey}>{row.tradeKey}: {row.businesses.toLocaleString()}</Badge>
                      ))}
                    </div>
                  ) : null}
                </div>
              </Card>

              <Card title="Discovery & verification jobs" subtitle="Pause, resume or cancel background jobs. Failures keep their error details and can be retried.">
                <JobsTable
                  jobs={data.jobs.filter((job) => ["automation_cycle", "discovery", "website_enrichment", "website_qualification", "verification", "lead_reverification", "deliverability_check"].includes(job.type)).slice(0, 12)}
                  busy={busy}
                  onRetry={(jobId) => void act("retry_job", { jobId })}
                  onAction={(action, jobId) => void handleJobAction(action, jobId)}
                />
              </Card>
            </div>

            <Card title="Recent bulk discovery runs" subtitle="Persistent run history with processed, new unique and staged email counts.">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[980px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Started", "Market", "Industry", "Source", "Status", "Processed / target", "New unique", "Emails staged", "Queries / errors", "Issue"].map((header) => (
                        <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.discovery.runs.map((row) => (
                      <tr key={row.id} className="align-top hover:bg-surface-muted">
                        <td className="px-3 py-2.5 text-ink-muted">{fmtDate(row.created_at)}</td>
                        <td className="px-3 py-2.5 font-medium text-ink">{[row.city, row.country].filter(Boolean).join(", ")}</td>
                        <td className="px-3 py-2.5 text-ink-soft">{row.industry ?? "All commercial"}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.source}</td>
                        <td className="px-3 py-2.5"><Badge tone={toneFor(row.status)}>{row.status}</Badge></td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.discovered.toLocaleString()} / {row.target.toLocaleString()}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.new_businesses.toLocaleString()}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.emails_staged.toLocaleString()}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{row.queries.toLocaleString()} / {row.errors.toLocaleString()}</td>
                        <td className="max-w-[250px] px-3 py-2.5 break-words text-[10px] leading-relaxed text-danger-700">{row.last_error ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.discovery.runs.length === 0 ? <p className="px-3 py-8 text-center text-xs text-ink-muted">No bulk runs yet. Start one above; the daily rotating discovery job still runs automatically.</p> : null}
              </div>
            </Card>
          </div>
        ) : null}

        {section === "leads" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
              <Stat label="Verified target progress" value={`${data.prospects.qualified.toLocaleString()} / ${data.prospects.target.toLocaleString()}`} hint={`${data.prospects.verifiedValid.toLocaleString()} provider/reply confirmed · ${data.prospects.remaining.toLocaleString()} remaining to verified target`} />
              <Stat label="Screened prospects" value={(counts.leads.byStatus.screened ?? 0).toLocaleString()} hint={`${counts.leads.total.toLocaleString()} total lead rows · ${counts.leads.active.toLocaleString()} active sendable · ${counts.leads.expired.toLocaleString()} expired`} />
              <Stat label="Email statuses" value={`${(counts.leads.byEmailStatus.valid ?? 0).toLocaleString()} confirmed`} hint={`${(counts.leads.byEmailStatus.unconfirmed ?? 0).toLocaleString()} unconfirmed are also eligible for outreach · ${Object.entries(counts.leads.byEmailStatus).filter(([key]) => !["valid", "unconfirmed"].includes(key)).map(([key, n]) => `${key} ${n}`).join(" · ")}`} />
              <Stat label="Messages queued / retrying" value={counts.messages.queued + counts.messages.retry} hint={`${counts.messages.sent} sent · ${counts.messages.failedPermanent} permanently failed`} />
              <Stat label="Outreach lifecycle" value={Object.entries(counts.leads.byOutreachStatus).map(([key, n]) => `${key.replaceAll("_", " ")} ${n}`).slice(0, 2).join(" · ") || "none"} hint={`replied ${counts.outreach.replied} · bounced ${counts.outreach.bounced} · unsubscribed ${counts.outreach.unsubscribed}`} />
            </div>
            <Card
              title="Prospect records"
              subtitle="Active leads include provider/reply-confirmed addresses and source-backed unconfirmed addresses that passed syntax and DNS/MX checks. Definite invalids, bounces and opt-outs remain blocked."
            >
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1280px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Business / source", "Email / status", "Category / location", "Verification metadata", "Outreach / reply", "Qualified / verified expiry", "Website evidence"].map((header) => (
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
                          {lead.source_url ? (
                            <a className="mt-0.5 block max-w-[220px] truncate text-[10px] text-accent-700 hover:underline" href={lead.source_url} target="_blank" rel="noreferrer">{lead.source_url}</a>
                          ) : null}
                        </td>
                        <td className="px-3 py-2.5">
                          <p className="font-mono text-[11px] text-ink-soft">{lead.email}</p>
                          <Badge tone={toneFor(lead.email_status)}>{lead.email_status}</Badge>
                          <p className="mt-1 text-[10px] text-ink-faint">score {lead.qualification_score} · {lead.confidence} confidence</p>
                        </td>
                        <td className="px-3 py-2.5 text-ink-soft">
                          <p>{lead.category ?? lead.trade_key ?? "—"}</p>
                          <p className="text-[10px] text-ink-faint">{[lead.city, lead.region, lead.country].filter(Boolean).join(", ") || "—"}</p>
                        </td>
                        <td className="px-3 py-2.5">
                          <p className="text-[11px] text-ink-soft">{lead.verification_provider ?? "builtin"} · {lead.verification_outcome ?? "—"}</p>
                          <p className="mt-0.5 text-[10px] text-ink-faint">{lead.verification_method ?? "dns_mx+smtp_rcpt"}</p>
                          <p className="mt-0.5 text-[10px] text-ink-faint">verified {fmtDate(lead.verified_at)}</p>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge tone={toneFor(lead.outreach_status)}>{lead.outreach_status.replaceAll("_", " ")}</Badge>
                          {lead.reply_classification ? <p className="mt-1 text-[10px] text-ink-faint">reply: {lead.reply_classification}</p> : null}
                          {lead.assigned_campaign_id ? <p className="mt-1 text-[10px] text-ink-faint">campaign {lead.assigned_campaign_id}</p> : null}
                        </td>
                        <td className="px-3 py-2.5 text-ink-muted">
                          <p>qualified {fmtDate(lead.qualified_at)}</p>
                          <p className="mt-0.5 text-[10px] text-danger-700">verify by {fmtDate(lead.verification_expires_at ?? lead.expires_at)}</p>
                        </td>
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
                    No qualified prospects yet. Run discovery, website enrichment/qualification, then verification. Only verified fresh prospects that meet the qualification mode are stored here.
                  </p>
                ) : null}
              </div>
            </Card>
          </div>
        ) : null}

        {section === "verification" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
              <Stat label="Pending queue" value={counts.queue.pending} hint="Staging only; never reported as verified prospects" />
              <Stat label="Qualified" value={counts.queue.qualified} hint="Explicit valid status, qualification threshold and freshness recorded" />
              <Stat label="Rejected / removed" value={counts.queue.rejected} hint="Rejected data purged; status, provider and outcome retained" />
              <Stat label="Explicit email statuses" value={Object.entries(counts.leads.byEmailStatus).map(([key, n]) => `${key} ${n}`).join(" · ") || "none yet"} hint="valid · invalid · risky · catch_all · unknown · pending · provider_error" />
              <Stat label="Websites awaiting check" value={counts.businesses.unverified} hint={`Verification expiry ${data.settings.verification_expiry_days ?? "30"} days · min score ${data.settings.qualification_min_score ?? "50"}`} />
            </div>
            <Card
              title="Email verification & provider outcomes"
              subtitle="Statuses are explicit: valid, invalid, risky, catch_all, unknown, pending, provider_error. Built-in DNS/MX + SMTP runs by default; an external HTTP provider is used only when explicitly configured. Syntax/MX alone never counts as mailbox proof; SMTP acceptance is a strong signal, not a delivery guarantee."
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
                        {["Email (staging only)", "Business", "Status / provider", "Stage 1", "Stage 2", "Attempts", "Next attempt / reason"].map((header) => (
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
                          <td className="px-3 py-2.5">
                            <Badge tone={toneFor(row.email_status)}>{row.email_status}</Badge>
                            <p className="mt-1 text-[10px] text-ink-faint">{row.verification_provider ?? "builtin"}{row.verification_outcome ? ` · ${row.verification_outcome}` : ""}</p>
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

        {section === "ai_campaigns" ? (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat
                label="Qualified leads available"
                value={aiData.availableLeads.toLocaleString()}
                hint={`${aiData.target.industry} · ${aiData.target.city ? `${aiData.target.city}, ` : ""}${aiData.target.country}`}
              />
              <Stat
                label="Scheduled messages"
                value={(todayAi?.metrics.queued ?? 0).toLocaleString()}
                hint="Queued, retrying or sending for the current campaign"
              />
              <Stat
                label="Sent total / today"
                value={`${(todayAi?.metrics.sent ?? 0).toLocaleString()} / ${(todayAi?.sentToday ?? 0).toLocaleString()}`}
                hint={`Global allowance today: ${automation.allowance.sentToday}/${sendLimit}`}
              />
              <Stat
                label="Replies / bounces"
                value={`${(todayAi?.metrics.replied ?? 0).toLocaleString()} / ${(todayAi?.metrics.bounced ?? 0).toLocaleString()}`}
                hint={`Reply rate ${pct(todayAi?.metrics.replyRate ?? 0)} · bounce rate ${pct(todayAi?.metrics.bounceRate ?? 0)}`}
              />
            </div>

            <div className="grid gap-3 rounded-2xl border border-line bg-surface px-4 py-3 text-xs shadow-card sm:grid-cols-3">
              <div>
                <p className="text-[10px] uppercase tracking-wide text-ink-faint">Last successful discovery</p>
                <p className="mt-1 font-medium text-ink">
                  {data.discovery.lastSuccessfulDiscovery ? fmtDate(data.discovery.lastSuccessfulDiscovery.finished_at ?? data.discovery.lastSuccessfulDiscovery.updated_at) : "No completed job yet"}
                </p>
                <p className="mt-0.5 text-[10px] text-ink-faint">
                  {data.discovery.lastSuccessfulDiscovery ? `Batch progress: ${data.discovery.lastSuccessfulDiscovery.progress?.slice(0, 90) ?? "completed"}` : "Start bulk discovery or wait for the daily workflow."}
                </p>
              </div>
              <div>
                <p className="text-[10px] uppercase tracking-wide text-ink-faint">Last successful verification</p>
                <p className="mt-1 font-medium text-ink">
                  {data.discovery.lastSuccessfulVerification ? fmtDate(data.discovery.lastSuccessfulVerification.finished_at ?? data.discovery.lastSuccessfulVerification.updated_at) : "No completed job yet"}
                </p>
                <p className="mt-0.5 text-[10px] text-ink-faint">Two-stage email verification and cleanup runs through the worker.</p>
              </div>
              <div>
                <p className="text-[10px] uppercase tracking-wide text-ink-faint">Last successful website check</p>
                <p className="mt-1 font-medium text-ink">
                  {data.discovery.lastSuccessfulWebsiteQualification ? fmtDate(data.discovery.lastSuccessfulWebsiteQualification.finished_at ?? data.discovery.lastSuccessfulWebsiteQualification.updated_at) : "No completed job yet"}
                </p>
                <p className="mt-0.5 text-[10px] text-ink-faint">Independent of email verification; qualified no-website leads enter the outreach pool.</p>
              </div>
            </div>

            <Card
              title="AI Campaigns"
              subtitle="Today's target industry and market. One subject/body template is generated per day and target, then personalized for each never-contacted qualified lead. Sending always stays inside your Gmail safety limits and ramp."
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={aiData.autopilot ? toneFor("active") : toneFor("pending")}>
                    <Sparkles className="size-3" /> {aiData.autopilot ? "Autopilot on" : "Manual approval"}
                  </Badge>
                  <Button size="sm" variant="secondary" loading={busy === "save_ai_settings"} onClick={() => void handleToggleAutopilot()}>
                    {aiData.autopilot ? "Switch to manual" : "Enable autopilot"}
                  </Button>
                </div>
              }
            >
              <div className="grid gap-5 xl:grid-cols-[1.15fr_1fr]">
                <div className="rounded-xl border border-line bg-surface-muted p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">Today&apos;s target · {aiData.day}</p>
                      <p className="mt-1 text-sm font-semibold text-ink">
                        {aiData.target.industry} · {aiData.target.city ? `${aiData.target.city}, ` : ""}{aiData.target.country}
                      </p>
                    </div>
                    {todayAi ? <Badge tone={toneFor(todayAi.status)}>{todayAi.status}</Badge> : <Badge>not generated</Badge>}
                  </div>

                  {todayAi ? (
                    <div className="mt-4">
                      <p className="text-sm font-semibold text-ink">{todayAi.name}</p>
                      <p className="mt-1 text-[11px] text-ink-faint">
                        Generated {fmtDate(todayAi.created_at)} · {todayAi.generation_source === "gemini" ? "Gemini" : "Built-in template"} · {todayAi.ai_provider ?? "template"}/{todayAi.ai_model ?? "built-in"}
                        {todayAi.approved_at ? ` · approved ${fmtDate(todayAi.approved_at)} by ${todayAi.approved_by ?? "admin"}` : " · awaiting approval"}
                      </p>
                      {todayAi.generation_warning ? (
                        <p className="mt-2 rounded-lg border border-caution-100 bg-caution-50 px-3 py-2 text-[11px] leading-relaxed text-caution-700">
                          {todayAi.generation_warning}
                        </p>
                      ) : null}
                      <div className="mt-3 rounded-xl border border-line bg-surface p-3">
                        <p className="text-[10px] font-medium uppercase text-ink-faint">Subject</p>
                        <p className="mt-1 text-xs font-medium text-ink">{todayAi.templateSubject ?? "—"}</p>
                        <details className="mt-2">
                          <summary className="cursor-pointer text-[11px] font-medium text-accent-700">View email template</summary>
                          <pre className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-ink-soft">
                            {todayAi.templateBody ?? "—"}
                          </pre>
                        </details>
                      </div>
                      <div className="mt-3 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                        <div className="rounded-lg border border-line bg-surface px-2.5 py-2">
                          <p className="text-ink-faint">Scheduled</p>
                          <p className="mt-0.5 font-semibold text-ink">{todayAi.metrics.queued}</p>
                        </div>
                        <div className="rounded-lg border border-line bg-surface px-2.5 py-2">
                          <p className="text-ink-faint">Sent today</p>
                          <p className="mt-0.5 font-semibold text-ink">{todayAi.sentToday}</p>
                        </div>
                        <div className="rounded-lg border border-line bg-surface px-2.5 py-2">
                          <p className="text-ink-faint">Replied</p>
                          <p className="mt-0.5 font-semibold text-ink">{todayAi.metrics.replied}</p>
                        </div>
                        <div className="rounded-lg border border-line bg-surface px-2.5 py-2">
                          <p className="text-ink-faint">Bounced</p>
                          <p className="mt-0.5 font-semibold text-ink">{todayAi.metrics.bounced}</p>
                        </div>
                      </div>
                      <div className="mt-4 flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant="primary"
                          loading={busy === "generate_ai_campaign"}
                          disabled={busy !== null}
                          onClick={() => void handleGenerateAi()}
                          icon={<Sparkles className="size-3.5" />}
                        >
                          Generate campaign now
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={busy === "preview_ai_campaign"}
                          disabled={busy !== null}
                          onClick={() => void handlePreviewAi(todayAi.id)}
                          icon={<FileText className="size-3.5" />}
                        >
                          Preview campaign
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={busy === "regenerate_ai_campaign"}
                          disabled={busy !== null}
                          onClick={() => void handleRegenerateAi(todayAi.id)}
                        >
                          Regenerate template
                        </Button>
                        {todayAi.status === "draft" ? (
                          <Button
                            size="sm"
                            variant="primary"
                            loading={busy === "approve_ai_campaign"}
                            disabled={busy !== null}
                            onClick={() => void handleApproveAi(todayAi.id)}
                            icon={<CheckCircle2 className="size-3.5" />}
                          >
                            Approve campaign
                          </Button>
                        ) : null}
                        {todayAi.status === "active" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={busy === "set_ai_campaign_status"}
                            disabled={busy !== null}
                            onClick={() => void handleAiStatus(todayAi.id, "paused")}
                            icon={<Pause className="size-3.5" />}
                          >
                            Pause sending
                          </Button>
                        ) : null}
                        {todayAi.status === "paused" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={busy === "set_ai_campaign_status"}
                            disabled={busy !== null}
                            onClick={() => void handleAiStatus(todayAi.id, "active")}
                            icon={<Play className="size-3.5" />}
                          >
                            Start sending
                          </Button>
                        ) : null}
                      </div>
                      {todayAi.status === "draft" ? (
                        <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
                          Draft campaigns do not queue or send messages. Approve to activate, or enable autopilot to approve future drafts automatically.
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <div className="mt-4 rounded-xl border border-dashed border-line bg-surface p-4 text-center">
                      <p className="text-xs text-ink-muted">No AI campaign has been generated for today yet.</p>
                      <Button
                        className="mt-3"
                        size="sm"
                        variant="primary"
                        loading={busy === "generate_ai_campaign"}
                        disabled={busy !== null}
                        onClick={() => void handleGenerateAi()}
                        icon={<Sparkles className="size-3.5" />}
                      >
                        Generate campaign now
                      </Button>
                      <p className="mt-2 text-[11px] leading-relaxed text-ink-faint">
                        {aiData.autopilot
                          ? "Autopilot will also generate it automatically when the daily workflow runs."
                          : "Manual approval mode: it will be saved as a draft for your review."}
                      </p>
                    </div>
                  )}
                </div>

                <div>
                  <p className="text-xs font-semibold text-ink">Target & AI provider settings</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">
                    {aiData.status.note} Environment variables (GEMINI_API_KEY, GEMINI_MODEL, AI_PROVIDER) override saved values.
                  </p>
                  <p className="mt-2 rounded-lg border border-line bg-surface-muted px-3 py-2 text-[11px] leading-relaxed text-ink-soft">
                    Qualification mode: <strong>{data.scheduler.qualificationMode === "any_legitimate" ? "any legitimate business with a verified public email" : "no official website"}</strong>. Generation uses verified prospect facts from the database and records the mode on the campaign; change it under Discovery settings.
                  </p>
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <Field label="Target country">
                      <select
                        className={INPUT}
                        value={aiForm.targetCountry}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, targetCountry: event.target.value }))}
                      >
                        {ALL_COUNTRIES.map((country) => (
                          <option key={country} value={country}>{country}</option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Target city (optional)" hint="Blank targets the whole country.">
                      <input
                        className={INPUT}
                        value={aiForm.targetCity}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, targetCity: event.target.value }))}
                        placeholder="All cities"
                      />
                    </Field>
                    <Field label="Target industry">
                      <select
                        className={INPUT}
                        value={aiForm.targetIndustry}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, targetIndustry: event.target.value }))}
                      >
                        {!CRAWL_TRADES.includes(aiForm.targetIndustry) && aiForm.targetIndustry ? (
                          <option value={aiForm.targetIndustry}>{aiForm.targetIndustry}</option>
                        ) : null}
                        {CRAWL_TRADES.map((trade) => (
                          <option key={trade} value={trade}>{trade}</option>
                        ))}
                      </select>
                    </Field>
                    <div className="sm:col-span-2">
                      <Field
                        label="Reusable campaign notes (optional)"
                        hint="Saved with your settings and reused in every AI generation (max 500 characters). Click Regenerate template to apply changed notes to today's existing campaign."
                      >
                        <textarea
                          className={TEXTAREA}
                          rows={3}
                          maxLength={500}
                          value={aiForm.notes}
                          onChange={(event) => setAiForm((prev) => ({ ...prev, notes: event.target.value }))}
                          placeholder="Example: Mention our free website consultation and that we work with local restaurants."
                        />
                      </Field>
                    </div>
                    <Field label="Campaign goal (optional)" hint="Guidance passed to the AI or fallback safety prompt.">
                      <input
                        className={INPUT}
                        maxLength={300}
                        value={aiForm.campaignGoal}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, campaignGoal: event.target.value }))}
                        placeholder="Start a genuine conversation and invite a short reply"
                      />
                    </Field>
                    <Field label="Campaign constraints (optional)" hint="Must-follow rules, e.g. concise, no fabricated claims, clear opt-out.">
                      <input
                        className={INPUT}
                        maxLength={500}
                        value={aiForm.campaignConstraints}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, campaignConstraints: event.target.value }))}
                        placeholder="No fabricated claims, no pressure, concise"
                      />
                    </Field>
                    <Field label="AI provider" hint="Template provider never makes external requests.">
                      <select
                        className={INPUT}
                        value={aiForm.provider}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, provider: event.target.value }))}
                      >
                        <option value="gemini">Google Gemini</option>
                        <option value="template">Built-in template only</option>
                      </select>
                    </Field>
                    <Field label="Model">
                      <input
                        className={INPUT}
                        value={aiForm.model}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, model: event.target.value }))}
                        placeholder="gemini-2.5-flash"
                      />
                    </Field>
                    <Field
                      label="Gemini API key"
                      hint={`${aiData.status.configured ? `Configured (${aiData.status.keySource})` : "Not configured"} — encrypted at rest, never shown again.`}
                    >
                      <input
                        className={INPUT}
                        type="password"
                        autoComplete="new-password"
                        value={aiForm.apiKey}
                        onChange={(event) => setAiForm((prev) => ({ ...prev, apiKey: event.target.value }))}
                        placeholder={aiData.status.configured ? "Enter a new key only to replace" : "Paste Gemini API key"}
                      />
                    </Field>
                  </div>
                  <label className="mt-3 flex items-start gap-2 rounded-xl border border-line bg-surface-muted p-3 text-xs text-ink-soft">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 accent-[var(--color-accent-600)]"
                      checked={aiForm.autopilot}
                      onChange={(event) => setAiForm((prev) => ({ ...prev, autopilot: event.target.checked }))}
                    />
                    <span>
                      <span className="font-medium text-ink">Autopilot</span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-faint">
                        Automatically generate and activate each day&apos;s campaign. Off means manual approval is required before any messages are queued.
                      </span>
                    </span>
                  </label>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      loading={busy === "save_ai_settings"}
                      disabled={busy !== null}
                      onClick={() => void handleSaveAiSettings()}
                      icon={<Save className="size-3.5" />}
                    >
                      Save AI settings
                    </Button>
                    {aiData.status.keySource === "admin" ? (
                      <Button size="sm" variant="ghost" loading={busy === "save_ai_settings"} disabled={busy !== null} onClick={() => void handleClearAiKey()}>
                        Remove saved key
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            </Card>

            {showPreview && previewToShow ? (
              <Card
                title="Personalized preview"
                subtitle={previewToShow.sample ? "Sample personalization using the current template (no unmatched lead/message yet)." : `Rendered for actual qualified leads/messages in ${previewToShow.campaignName ?? "this campaign"}.`}
                action={<Button size="sm" variant="ghost" onClick={() => setShowPreview(false)} icon={<X className="size-3.5" />}>Close</Button>}
              >
                <div className="space-y-3">
                  {previewToShow.messages.map((message, index) => (
                    <div key={`${message.email}-${index}`} className="rounded-xl border border-line bg-surface-muted p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-ink">{message.businessName}</p>
                        <div className="flex items-center gap-2">
                          {message.sample ? <Badge tone={toneFor("pending")}>sample</Badge> : null}
                          <span className="font-mono text-[10px] text-ink-faint">{message.email}</span>
                        </div>
                      </div>
                      <p className="mt-2 text-xs font-medium text-ink">{message.subject}</p>
                      <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-[11px] leading-relaxed text-ink-soft">{message.body}</pre>
                    </div>
                  ))}
                  {previewToShow.messages.length === 0 ? <p className="text-xs text-ink-muted">Generate a campaign first to preview personalized messages.</p> : null}
                </div>
              </Card>
            ) : null}

            <Card title="Previous campaigns" subtitle="Generated daily campaigns, targets and performance from the outreach ledger.">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[960px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Day", "Target", "Status", "Provider", "Scheduled", "Sent", "Replies", "Bounces", "Rates", ""].map((header) => (
                        <th key={header} className="px-3 py-2.5 font-medium">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {aiData.campaigns.map((campaign) => (
                      <tr key={campaign.id} className="align-top hover:bg-surface-muted">
                        <td className="px-3 py-2.5 font-mono text-[11px] text-ink-soft">{campaign.generation_day ?? "—"}</td>
                        <td className="px-3 py-2.5">
                          <p className="font-medium text-ink">{campaign.target_industry ?? "—"}</p>
                          <p className="text-[10px] text-ink-faint">{[campaign.target_city, campaign.target_country].filter(Boolean).join(", ")}</p>
                        </td>
                        <td className="px-3 py-2.5"><Badge tone={toneFor(campaign.status)}>{campaign.status}</Badge></td>
                        <td className="px-3 py-2.5 text-ink-muted">{campaign.generation_source === "gemini" ? "Gemini" : "Template"}<p className="text-[10px] text-ink-faint">{campaign.ai_model ?? "—"}</p></td>
                        <td className="px-3 py-2.5 text-ink-muted">{campaign.metrics.queued}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{campaign.metrics.sent}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{campaign.metrics.replied}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{campaign.metrics.bounced}</td>
                        <td className="px-3 py-2.5 text-ink-muted">{pct(campaign.metrics.replyRate)} / {pct(campaign.metrics.bounceRate)}</td>
                        <td className="px-3 py-2.5">
                          <Button size="sm" variant="secondary" loading={busy === "preview_ai_campaign"} disabled={busy !== null} onClick={() => void handlePreviewAi(campaign.id)}>
                            Preview
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {aiData.campaigns.length === 0 ? <p className="px-3 py-8 text-center text-xs text-ink-muted">No AI campaigns yet. Generate one above or let autopilot create it during the daily workflow.</p> : null}
              </div>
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
                      setCampaignForm({ campaignId: "", name: "", description: "", templateId: defaultTemplate, dailyLimit: "", status: "active", qualificationMode: data.scheduler.qualificationMode });
                    }}
                  >
                    New campaign
                  </Button>
                }
              >
                <div className="space-y-3">
                  {manualCampaigns.map((campaign) => (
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
                                qualificationMode: campaign.qualification_mode ?? data.scheduler.qualificationMode,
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
                  {manualCampaigns.length === 0 ? <p className="text-xs text-ink-muted">No manual campaigns yet.</p> : null}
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
                  <Field label="Qualification mode" hint="Only valid, fresh, deduplicated prospects are eligible in either mode.">
                    <select className={INPUT} value={campaignForm.qualificationMode} onChange={(event) => setCampaignForm((prev) => ({ ...prev, qualificationMode: event.target.value }))}>
                      <option value="no_website">No official website (strict legacy mode)</option>
                      <option value="any_legitimate">Any legitimate business with a verified public email</option>
                    </select>
                  </Field>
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
                        setCampaignForm({ campaignId: "", name: "", description: "", templateId: defaultTemplate, dailyLimit: "", status: "active", qualificationMode: data.scheduler.qualificationMode });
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
              subtitle="Conservative limits are configurable. The safest warm-up profile is 5/day, 1/hour, 30s delay and one email per prospect; automatic bounce monitoring pauses sending when risk exceeds the threshold."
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
                <Field label="Hourly send limit" hint="Hard cap per UTC hour (1–50).">
                  <input className={INPUT} type="number" min={1} max={50} value={settingsValue("hourly_send_limit")} onChange={(event) => setSettingField("hourly_send_limit", event.target.value)} />
                </Field>
                <Field label="Send delay (ms)" hint="Delay between messages (0–60000). 2000 = 2 seconds.">
                  <input className={INPUT} type="number" min={0} max={60000} step={500} value={settingsValue("send_delay_ms")} onChange={(event) => setSettingField("send_delay_ms", event.target.value)} />
                </Field>
                <Field label="Max emails per prospect" hint="Configured guard 1–5. The existing duplicate-send ledger still enforces at most one initial outreach per unique email.">
                  <input className={INPUT} type="number" min={1} max={5} value={settingsValue("max_emails_per_prospect")} onChange={(event) => setSettingField("max_emails_per_prospect", event.target.value)} />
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
                <Field label="Retention window (days)" hint="Expired leads, staging queue rows and message bodies older than this are removed; sent mail, replies, opt-outs, bounces, suppressions and audit history remain.">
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
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("sending_enabled") !== "false"} onChange={(event) => setSettingField("sending_enabled", event.target.checked ? "true" : "false")} />
                    Sending enabled
                  </label>
                  <label className="flex items-center gap-2 text-xs font-medium text-ink-soft">
                    <input type="checkbox" className="size-4 accent-[var(--color-accent-600)]" checked={settingsValue("deliverability_guard_enabled") !== "false"} onChange={(event) => setSettingField("deliverability_guard_enabled", event.target.checked ? "true" : "false")} />
                    Deliverability guard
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
            <Card title="Reply classifications" subtitle="Replies are linked to prospect/campaign, follow-ups pause, opt-outs suppress immediately, and meaningful replies notify.">
              <div className="flex flex-wrap gap-1.5">
                {["interested", "not_interested", "info_request", "referral", "out_of_office", "unsubscribe", "other"].map((label) => (
                  <Badge key={label} tone={label === "interested" ? toneFor("active") : label === "unsubscribe" ? toneFor("unsubscribed") : undefined}>
                    {label.replaceAll("_", " ")}: {counts.outreach.repliesByClassification[label] ?? 0}
                  </Badge>
                ))}
              </div>
            </Card>
            <Card title="Outreach history" subtitle="Permanent minimal ledger keyed by email + business identity. Kept across retention cleanup and checked before any new send.">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1100px] text-left text-xs">
                  <thead className="bg-surface-muted text-[11px] text-ink-muted">
                    <tr>
                      {["Status", "Recipient / business", "Subject", "Reply classification", "Sent", "Replied", "Bounced", "Campaign / error"].map((header) => (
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
                        <td className="max-w-[200px] px-3 py-2.5">
                          {row.reply_classification ? <Badge tone={row.reply_classification === "interested" ? toneFor("active") : undefined}>{row.reply_classification.replaceAll("_", " ")}</Badge> : <span className="text-ink-faint">—</span>}
                          {row.reply_excerpt ? <p className="mt-1 line-clamp-2 break-words text-[10px] leading-relaxed text-ink-faint">{row.reply_excerpt}</p> : null}
                        </td>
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
              <Stat label="Next automation cycle" value={fmtDate(data.scheduler.nextRunAt)} hint={`Every ${data.scheduler.cycleHours}h · window ${data.scheduler.windowMinutes}m · last ${data.scheduler.lastCycleStatus ?? "never"}${data.scheduler.consecutiveFailures ? ` · ${data.scheduler.consecutiveFailures} consecutive failure(s)` : ""}`} />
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
                  <p className="mt-1 text-[10px] leading-relaxed text-ink-faint">Header: Authorization: Bearer $CRON_SECRET. Enqueues the current idempotent 12h automation cycle (safe to ping repeatedly). Schedule every 12h or daily; worker endpoint drains the bounded work.</p>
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
                <JobsTable
                  jobs={data.jobs}
                  busy={busy}
                  onRetry={(jobId) => void act("retry_job", { jobId })}
                  onAction={(action, jobId) => void handleJobAction(action, jobId)}
                />
              </Card>
              <div className="space-y-5">
                <Card title="Scheduler cycles" subtitle="Persisted cycle checkpoints, heartbeat and last-success tracking; failures notify after repeated failure.">
                  <div className="scroll-slim max-h-52 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-surface-muted text-[11px] text-ink-muted">
                        <tr><th className="px-2 py-2 font-medium">Cycle</th><th className="px-2 py-2 font-medium">Status</th><th className="px-2 py-2 font-medium">Trigger</th><th className="px-2 py-2 font-medium">Started</th></tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {data.scheduler.cycles.map((cycle) => (
                          <tr key={cycle.cycle_key}>
                            <td className="px-2 py-2 font-mono text-[11px] text-ink-soft">{cycle.cycle_key}</td>
                            <td className="px-2 py-2"><Badge tone={toneFor(cycle.status)}>{cycle.status}</Badge></td>
                            <td className="px-2 py-2 text-ink-muted">{cycle.triggered_by ?? "—"}</td>
                            <td className="px-2 py-2 text-ink-muted">{fmtDate(cycle.started_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {data.scheduler.cycles.length === 0 ? <p className="px-2 py-3 text-xs text-ink-faint">No automation cycles recorded yet.</p> : null}
                  </div>
                </Card>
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
        </main>
      </div>
    </div>
  );
}

function JobsTable({
  jobs,
  busy,
  onRetry,
  onAction,
}: {
  jobs: JobRow[];
  busy: string | null;
  onRetry: (jobId: string) => void;
  onAction?: (action: "pause_job" | "resume_job" | "cancel_job", jobId: string) => void;
}) {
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
                <div className="flex flex-wrap gap-1.5">
                  {job.status === "failed" ? (
                    <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => onRetry(job.id)}>
                      Retry
                    </Button>
                  ) : null}
                  {onAction && ["pending", "running"].includes(job.status) ? (
                    <>
                      <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => onAction("pause_job", job.id)}>
                        Pause
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onAction("cancel_job", job.id)}>
                        Cancel
                      </Button>
                    </>
                  ) : null}
                  {onAction && job.status === "paused" ? (
                    <>
                      <Button size="sm" variant="primary" disabled={busy !== null} onClick={() => onAction("resume_job", job.id)}>
                        Resume
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onAction("cancel_job", job.id)}>
                        Cancel
                      </Button>
                    </>
                  ) : null}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {jobs.length === 0 ? <p className="px-3 py-8 text-center text-xs text-ink-muted">No jobs yet. Trigger a pipeline step or ping the daily cron endpoint.</p> : null}
    </div>
  );
}

