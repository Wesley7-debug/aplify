import { getBoolSetting, getNumberSetting, getSetting, nowIso, setSetting } from "@/lib/db";
import { getSendingSafetyMetrics, pauseAutomation, recordSystemEvent } from "@/lib/automation";
import { notify } from "@/lib/notifications";
import { getGmailAccount } from "@/lib/gmail";
import { defaultDnsResolver, type DnsResolver } from "@/lib/verification/dns";

export type SenderAuthStatus = "present" | "missing" | "unknown";
export type SenderRisk = "low" | "medium" | "high" | "unknown";

export interface SenderHealth {
  domain: string | null;
  spf: SenderAuthStatus;
  dkim: SenderAuthStatus;
  dmarc: SenderAuthStatus;
  dmarcPolicy: string | null;
  dkimSelector: string | null;
  risk: SenderRisk;
  summary: string;
  checkedAt: string;
  checked: boolean;
}

function txtData(records: Array<{ type: number; data: string }>): string[] {
  return records
    .filter((record) => record.type === 16)
    .map((record) => record.data.replace(/^"|"$/g, "").replace(/"\s+"/g, "").trim());
}

function senderDomainFromEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : null;
}

/**
 * Responsible sender-domain authentication monitoring. This checks public DNS
 * records only; it never attempts to bypass spam filtering and makes no inbox
 * placement guarantee.
 */
export async function checkSenderHealth(options: {
  domain?: string | null;
  resolver?: DnsResolver;
} = {}): Promise<SenderHealth> {
  const resolver = options.resolver ?? defaultDnsResolver;
  const checkedAt = nowIso();
  let domain = (options.domain ?? "").trim().toLowerCase();
  if (!domain) {
    const account = await getGmailAccount();
    domain = senderDomainFromEmail(account?.email ?? "") ?? (process.env.SENDER_DOMAIN ?? "").trim().toLowerCase();
  }
  if (!domain) {
    return {
      domain: null,
      spf: "unknown",
      dkim: "unknown",
      dmarc: "unknown",
      dmarcPolicy: null,
      dkimSelector: null,
      risk: "unknown",
      summary: "No connected sender domain yet; sender authentication has not been checked.",
      checkedAt,
      checked: false,
    };
  }

  const selectors = (process.env.DKIM_SELECTORS || "google")
    .split(",")
    .map((selector) => selector.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 5);
  if (selectors.length === 0) selectors.push("google");

  const [rootTxt, dmarcTxt] = await Promise.all([
    resolver.resolve(domain, "TXT").catch(() => null),
    resolver.resolve(`_dmarc.${domain}`, "TXT").catch(() => null),
  ]);

  let spf: SenderAuthStatus = "unknown";
  if (rootTxt) {
    spf = txtData(rootTxt.records).some((value) => /^v=spf1(?:\s|$)/i.test(value)) ? "present" : "missing";
  }
  let dmarc: SenderAuthStatus = "unknown";
  let dmarcPolicy: string | null = null;
  if (dmarcTxt) {
    const record = txtData(dmarcTxt.records).find((value) => /^v=DMARC1(?:\s|;|$)/i.test(value));
    if (record) {
      dmarc = "present";
      dmarcPolicy = /\bp=([a-z]+)/i.exec(record)?.[1]?.toLowerCase() ?? null;
    } else {
      dmarc = "missing";
    }
  }

  let dkim: SenderAuthStatus = "unknown";
  let dkimSelector: string | null = null;
  for (const selector of selectors) {
    const name = `${selector}._domainkey.${domain}`;
    const answer = await resolver.resolve(name, "CNAME").catch(() => null);
    if (!answer) continue;
    if (answer.records.some((record) => record.type === 5 || record.type === 16)) {
      dkim = "present";
      dkimSelector = selector;
      break;
    }
    dkim = "missing";
  }
  if (dkim === "unknown") {
    // Some zones publish DKIM as TXT instead of CNAME.
    for (const selector of selectors) {
      const answer = await resolver.resolve(`${selector}._domainkey.${domain}`, "TXT").catch(() => null);
      if (!answer) continue;
      if (txtData(answer.records).some((value) => /v=DKIM1/i.test(value))) {
        dkim = "present";
        dkimSelector = selector;
        break;
      }
      dkim = "missing";
    }
  }

  const metrics = await getSendingSafetyMetrics(30);
  const threshold = Math.max(0.01, await getNumberSetting("bounce_pause_threshold", 0.05));
  let risk: SenderRisk;
  if (spf === "unknown" && dmarc === "unknown" && dkim === "unknown") {
    risk = "unknown";
  } else if ((spf === "missing" && dmarc === "missing") || (metrics.sent >= 10 && metrics.bounceRate > threshold * 0.7)) {
    risk = "high";
  } else if (dmarc === "missing" || spf === "missing" || dkim === "missing") {
    risk = "medium";
  } else {
    risk = "low";
  }
  const summary = `${domain}: SPF ${spf}, DKIM ${dkim}${dkimSelector ? ` (${dkimSelector})` : ""}, DMARC ${dmarc}${dmarcPolicy ? ` p=${dmarcPolicy}` : ""}. Risk: ${risk}.`;
  await setSetting("deliverability_last_check_at", checkedAt);
  await setSetting("sender_health_domain", domain);
  await setSetting("sender_spf_status", spf);
  await setSetting("sender_dkim_status", dkim);
  await setSetting("sender_dmarc_status", dmarc);
  await setSetting("sender_health_risk", risk);
  await setSetting("sender_health_summary", summary);
  return { domain, spf, dkim, dmarc, dmarcPolicy, dkimSelector, risk, summary, checkedAt, checked: true };
}

export async function getSenderHealth(): Promise<{
  domain: string | null;
  spf: string;
  dkim: string;
  dmarc: string;
  risk: string;
  summary: string;
  lastCheckAt: string | null;
  guardEnabled: boolean;
}> {
  const storedDomain = (await getSetting("sender_health_domain", "")).trim().toLowerCase();
  const account = storedDomain ? null : await getGmailAccount();
  const domain =
    storedDomain || senderDomainFromEmail(account?.email ?? "") || (process.env.SENDER_DOMAIN ?? "").trim().toLowerCase() || null;
  return {
    domain,
    spf: await getSetting("sender_spf_status", "unknown"),
    dkim: await getSetting("sender_dkim_status", "unknown"),
    dmarc: await getSetting("sender_dmarc_status", "unknown"),
    risk: await getSetting("sender_health_risk", "unknown"),
    summary: await getSetting("sender_health_summary", ""),
    lastCheckAt: (await getSetting("deliverability_last_check_at", "")) || null,
    guardEnabled: await getBoolSetting("deliverability_guard_enabled", true),
  };
}

export async function isSendingBlockedByDeliverability(): Promise<{ blocked: boolean; reason: string | null }> {
  const guard = await getBoolSetting("deliverability_guard_enabled", true);
  if (!guard) return { blocked: false, reason: null };
  const risk = await getSetting("sender_health_risk", "unknown");
  if (risk === "high" || risk === "critical") {
    const summary = await getSetting("sender_health_summary", "");
    return {
      blocked: true,
      reason: summary || "Sender authentication risk is high; sending paused until resolved.",
    };
  }
  return { blocked: false, reason: null };
}

/** Run a periodic check and pause/notify when elevated sender risk is detected. */
export async function runDeliverabilityCheck(options: {
  resolver?: DnsResolver;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
} = {}): Promise<SenderHealth> {
  const health = await checkSenderHealth({ resolver: options.resolver });
  if (health.checked) {
    await recordSystemEvent(health.risk === "high" ? "warn" : "info", `Sender deliverability check: ${health.summary}`, {
      spf: health.spf,
      dkim: health.dkim,
      dmarc: health.dmarc,
      risk: health.risk,
    });
  }
  if (health.risk === "high") {
    const reason = `Deliverability risk is high. ${health.summary}`;
    await pauseAutomation(reason, "deliverability_guard");
    await notify({
      type: "deliverability_pause",
      level: "error",
      title: "Sending paused: elevated sender deliverability risk",
      message: reason,
      dedupeKey: `deliverability:${health.domain}:high:${new Date().toISOString().slice(0, 10)}`,
      data: { domain: health.domain, spf: health.spf, dkim: health.dkim, dmarc: health.dmarc },
    });
    options.log?.("error", reason, { domain: health.domain });
  } else {
    options.log?.("info", `Sender deliverability check: ${health.summary}`);
  }
  return health;
}
