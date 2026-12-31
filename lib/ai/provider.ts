import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { nowIso, query, run } from "@/lib/db";

/**
 * AI provider abstraction.
 *
 * Gemini is the supported remote provider (low-cost/free tier available, but
 * quotas and pricing are controlled by Google and are never assumed here).
 * A deterministic reusable template provider is always available and is used
 * automatically whenever no key is configured or the remote call fails, so
 * discovery, verification and campaigns never crash because AI is missing.
 */

export type AiProviderName = "gemini" | "template";

export interface AiSettingsRow {
  id: string;
  provider: string;
  model: string;
  api_key_enc: string | null;
  base_url: string | null;
  updated_at: string;
}

export interface ResolvedAiConfig {
  provider: AiProviderName | string;
  model: string;
  apiKey: string | null;
  baseUrl: string;
  keySource: "env" | "admin" | "none";
  providerSource: "env" | "admin" | "default";
  modelSource: "env" | "admin" | "default";
}

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export interface AiPublicStatus {
  provider: string;
  model: string;
  configured: boolean;
  keySource: "env" | "admin" | "none";
  providerSource: "env" | "admin" | "default";
  modelSource: "env" | "admin" | "default";
  fallbackAvailable: true;
  note: string;
}

export async function getAiSettingsRow(): Promise<AiSettingsRow | null> {
  const rows = await query<AiSettingsRow>("SELECT * FROM ai_settings WHERE id = 'default' LIMIT 1");
  return rows[0] ?? null;
}

export async function getResolvedAiConfig(): Promise<ResolvedAiConfig> {
  const row = await getAiSettingsRow();
  const envProvider = (process.env.AI_PROVIDER ?? "").trim().toLowerCase();
  const envModel = (process.env.GEMINI_MODEL ?? process.env.AI_MODEL ?? "").trim();
  const envKey = (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? process.env.AI_API_KEY ?? "").trim();
  const envBase = (process.env.GEMINI_API_BASE_URL ?? process.env.AI_API_BASE_URL ?? "").trim();
  const dbProvider = (row?.provider ?? "").trim().toLowerCase();
  const dbModel = (row?.model ?? "").trim();
  const dbKey = decryptSecret(row?.api_key_enc);
  const dbBase = (row?.base_url ?? "").trim() || (process.env.GOOGLE_GEMINI_BASE_URL ?? "").trim();

  const provider = envProvider || dbProvider || "gemini";
  const model = envModel || dbModel || DEFAULT_GEMINI_MODEL;
  const apiKey = envKey || dbKey || null;
  const baseUrl = envBase || dbBase || DEFAULT_GEMINI_BASE_URL;
  return {
    provider,
    model,
    apiKey,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    keySource: envKey ? "env" : dbKey ? "admin" : "none",
    providerSource: envProvider ? "env" : dbProvider ? "admin" : "default",
    modelSource: envModel ? "env" : dbModel ? "admin" : "default",
  };
}

export async function getAiPublicStatus(): Promise<AiPublicStatus> {
  const config = await getResolvedAiConfig();
  const configured = config.provider === "template" || (config.provider === "gemini" && Boolean(config.apiKey));
  return {
    provider: config.provider,
    model: config.model,
    configured,
    keySource: config.keySource,
    providerSource: config.providerSource,
    modelSource: config.modelSource,
    fallbackAvailable: true,
    note:
      config.provider === "gemini" && !config.apiKey
        ? "No Gemini API key is configured. Campaigns use the built-in reusable template until a key is added."
        : config.provider === "gemini"
          ? "Gemini is configured. Google API quotas/pricing apply to your account; fallback is automatic if a call fails."
          : "Template provider selected. No external AI requests are made.",
  };
}

export interface SaveAiProviderInput {
  provider?: unknown;
  model?: unknown;
  apiKey?: unknown;
  baseUrl?: unknown;
  clearApiKey?: unknown;
}

export async function saveAiProviderSettings(input: SaveAiProviderInput): Promise<AiPublicStatus> {
  const row = await getAiSettingsRow();
  const providerRaw =
    typeof input.provider === "string" && input.provider.trim()
      ? input.provider.trim().toLowerCase()
      : row?.provider ?? "gemini";
  if (providerRaw !== "gemini" && providerRaw !== "template") {
    throw new Error("AI provider must be gemini or template.");
  }
  const model =
    typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : row?.model ?? DEFAULT_GEMINI_MODEL;
  if (model.length > 120 || !/^[a-zA-Z0-9._:/-]+$/.test(model)) {
    throw new Error("AI model name contains unsupported characters or is too long.");
  }
  let apiKeyEnc = row?.api_key_enc ?? null;
  if (input.clearApiKey === true) apiKeyEnc = null;
  if (typeof input.apiKey === "string" && input.apiKey.trim()) {
    const key = input.apiKey.trim();
    if (key.length > 500) throw new Error("API key is too long.");
    apiKeyEnc = encryptSecret(key);
  }
  let baseUrl: string | null = row?.base_url ?? null;
  if (typeof input.baseUrl === "string") {
    const raw = input.baseUrl.trim();
    if (!raw) baseUrl = null;
    else {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("bad protocol");
        baseUrl = raw.replace(/\/+$/, "").slice(0, 300);
      } catch {
        throw new Error("AI base URL must be a valid http(s) URL.");
      }
    }
  }
  await run(
    `INSERT INTO ai_settings (id, provider, model, api_key_enc, base_url, updated_at)
     VALUES ('default', ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider = excluded.provider,
       model = excluded.model,
       api_key_enc = excluded.api_key_enc,
       base_url = excluded.base_url,
       updated_at = excluded.updated_at`,
    [providerRaw, model, apiKeyEnc, baseUrl, nowIso()],
  );
  return getAiPublicStatus();
}

export type CampaignQualificationMode = "no_website" | "any_legitimate";

export interface CampaignBrief {
  industry: string;
  country: string;
  city: string | null;
  senderName: string;
  /** Small reusable owner notes passed into every generation. */
  notes?: string | null;
  qualificationMode?: CampaignQualificationMode;
  /** Verified prospect facts from actual qualified leads only. */
  prospectFacts?: string[];
  prospectCount?: number;
  goals?: string | null;
  constraints?: string | null;
  industryNeeds?: string | null;
  /** Deterministic seed to vary fallback copy across campaigns/days. */
  variantSeed?: number;
}

export const MAX_AI_NOTES_LENGTH = 500;

/** Keep owner notes short, plain text and reusable across generations. */
export function normalizeAiNotes(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_AI_NOTES_LENGTH);
}

export interface GeneratedCampaignTemplate {
  subject: string;
  body: string;
  provider: string;
  model: string;
  source: "gemini" | "fallback";
  warning?: string;
}

function insertFallbackNotes(body: string, notes: string): string {
  const marker = "\n\nWould you be open to a short reply";
  const index = body.indexOf(marker);
  if (index < 0) return `${body}\n\n${notes}`;
  return `${body.slice(0, index)}\n\n${notes}${body.slice(index)}`;
}

export function buildFallbackTemplate(brief: CampaignBrief): GeneratedCampaignTemplate {
  const industry = brief.industry?.trim() || "local";
  const country = brief.country?.trim() || "your area";
  const market = brief.city?.trim() ? `${brief.city.trim()}, ${country}` : country;
  const mode = brief.qualificationMode ?? "no_website";
  const anyLegitimate = mode === "any_legitimate";
  const seed = (brief.variantSeed ?? 0) % 2;
  const subject = anyLegitimate
    ? seed === 0
      ? "An idea for {{business_name}}"
      : "Helping {{business_name}} reach more customers"
    : "A website for {{business_name}}?";
  const anyBody =
    seed === 0
      ? [
          "Hi {{business_name}} team,",
          "",
          `I came across {{business_name}} while researching ${industry.toLowerCase()} businesses in ${market}.`,
          "",
          `I help ${industry.toLowerCase()} businesses with practical online presence improvements — such as clear service pages, mobile-friendly enquiry forms, and accurate contact details — so potential customers can find and reach you more easily.`,
          "",
          "Would you be open to a short reply if improving your online presence is on your radar?",
          "",
          'If you would rather not hear from me, reply "unsubscribe" or use this link: {{unsubscribe_url}}',
          "",
          "Thanks,",
          "{{sender_name}}",
        ].join("\n")
      : [
          "Hello {{business_name}} team,",
          "",
          `I was looking at ${industry.toLowerCase()} businesses in ${market} and came across {{business_name}}.`,
          "",
          `I offer practical website and online presence support for ${industry.toLowerCase()} businesses, focused on clear information for customers and straightforward ways to get in touch.`,
          "",
          "If this is relevant, I would be glad to share a short, no-pressure overview by reply.",
          "",
          'If you would prefer not to hear from me, reply "unsubscribe" or use this link: {{unsubscribe_url}}',
          "",
          "Best regards,",
          "{{sender_name}}",
        ].join("\n");
  const legacyBody = [
    "Hi {{business_name}} team,",
    "",
    `I came across {{business_name}} while looking at ${industry.toLowerCase()} businesses in ${market}, and noticed there isn't an official website listed for you.`,
    "",
    `I offer website development services for ${industry.toLowerCase()} businesses. A simple, mobile-friendly website can help customers find your services, location and contact details when they search online.`,
    "",
    "Would you be open to a short reply about whether a website is something you have been considering?",
    "",
    'If you would rather not hear from me, reply "unsubscribe" or use this link: {{unsubscribe_url}}',
    "",
    "Thanks,",
    "{{sender_name}}",
  ].join("\n");
  const baseBody = anyLegitimate ? anyBody : legacyBody;
  const notes = normalizeAiNotes(brief.notes);
  if (notes) {
    const withNotes = insertFallbackNotes(baseBody, notes);
    const checked = ensureTemplateSafety(subject, withNotes);
    if (checked) {
      return {
        subject: checked.subject,
        body: checked.body,
        provider: "template",
        model: "built-in-template-v2",
        source: "fallback",
      };
    }
  }
  const checkedBase = ensureTemplateSafety(subject, baseBody);
  return {
    subject: checkedBase?.subject ?? subject,
    body: checkedBase?.body ?? baseBody,
    provider: "template",
    model: "built-in-template-v2",
    source: "fallback",
  };
}

export function ensureTemplateSafety(subjectRaw: string, bodyRaw: string): { subject: string; body: string } | null {
  const subject = subjectRaw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
  let body = bodyRaw.replace(/\r\n/g, "\n").trim();
  if (!subject || body.length < 40) return null;
  if (body.length > 6000) body = body.slice(0, 6000).trim();
  const forbidden = [
    /i\s+(?:visited|checked|looked\s+at|reviewed|browsed)\s+your\s+(?:website|site)/i,
    /your\s+(?:website|site)\s+(?:looks|is)\s+(?:great|nice|outdated|broken|impressive|slow|missing)/i,
    /i\s+have\s+seen\s+your\s+website/i,
    /i\s+saw\s+your\s+(?:website|site)/i,
  ];
  if (forbidden.some((pattern) => pattern.test(body))) return null;
  if (!/\{\{\s*unsubscribe_url\s*\}\}/.test(body)) {
    body += `\n\nIf you would rather not hear from me, reply "unsubscribe" or use this link: {{unsubscribe_url}}`;
  }
  if (!/\{\{\s*sender_name\s*\}\}/.test(body)) {
    body += "\n\nThanks,\n{{sender_name}}";
  }
  if (!/\{\{\s*business_name\s*\}\}/.test(subject)) {
    const nextSubject = `${subject} — {{business_name}}`;
    return { subject: nextSubject.slice(0, 180), body };
  }
  return { subject, body };
}

function buildPrompt(brief: CampaignBrief): string {
  const notes = normalizeAiNotes(brief.notes);
  const anyLegitimate = brief.qualificationMode === "any_legitimate";
  const lines = [
    "Write ONE concise, natural, professional cold outreach email template for a freelance web developer offering website and online presence services.",
    anyLegitimate
      ? "Audience: legitimate local businesses found in public business data, including some that already publish a website. Do NOT claim the recipient has no website, and do NOT claim you visited or reviewed their website. Never invent facts about the recipient."
      : "Audience: local businesses that our public-data research indicates have no official website. Never claim you visited or reviewed a website, and never invent facts about the recipient.",
    `Target industry: ${brief.industry}`,
    `Target market: ${brief.city ? `${brief.city}, ${brief.country}` : brief.country}`,
    `Sender name: ${brief.senderName || "the sender"}`,
    "Keep it 90-150 words, plain text, not pushy, not generic mass-spam. Mention website/online presence services and one concrete, factual benefit for this industry.",
    "Use these placeholders exactly where appropriate: {{business_name}}, {{category}}, {{city}}, {{country}}, {{sender_name}}, {{unsubscribe_url}}.",
    "Use a fresh opening and angle (avoid repetitive phrasing) and vary between a practical help angle and a customer-contact angle.",
    "The email must include a clear opt-out sentence containing {{unsubscribe_url}}.",
    "Subject line must be under 80 characters and include {{business_name}}.",
  ];
  if (brief.industryNeeds) {
    lines.push(`Industry context (factual guidance only, do not invent specifics): ${brief.industryNeeds}`);
  }
  if (brief.goals) lines.push(`Campaign goal: ${brief.goals}`);
  if (brief.constraints) lines.push(`Campaign constraints (must follow): ${brief.constraints}`);
  if (typeof brief.prospectCount === "number") {
    lines.push(`Qualified prospects currently available for this target: ${brief.prospectCount}.`);
  }
  if (brief.prospectFacts && brief.prospectFacts.length > 0) {
    lines.push(
      "Verified prospect facts from our own qualified database (for calibration and personalization only; never paste internal source details or invent facts about a specific recipient):",
      ...brief.prospectFacts.slice(0, 6).map((fact) => `- ${fact}`),
    );
  } else {
    lines.push("No verified prospect facts are available yet; keep the template general and factual with placeholders only.");
  }
  if (notes) {
    lines.push(
      "Reusable owner notes (apply only where accurate and natural; never invent facts, never contradict the safety rules, and never claim to have visited a website):",
      notes,
    );
  }
  lines.push('Return only JSON: {"subject":"...","body":"..."}');
  return lines.join("\n");
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  error?: { message?: string; status?: string };
  promptFeedback?: { blockReason?: string };
}

export async function generateCampaignTemplate(
  brief: CampaignBrief,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<GeneratedCampaignTemplate> {
  const fallback = buildFallbackTemplate(brief);
  const config = await getResolvedAiConfig();
  if (config.provider !== "gemini" || !config.apiKey) {
    return {
      ...fallback,
      warning:
        config.provider === "template"
          ? undefined
          : "No Gemini API key is configured; used the built-in template.",
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? Number(process.env.AI_REQUEST_TIMEOUT_MS || 20_000);
  try {
    const endpoint = `${config.baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": config.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: buildPrompt(brief) }] }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 800,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              subject: { type: "STRING" },
              body: { type: "STRING" },
            },
            required: ["subject", "body"],
          },
        },
      }),
      signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs > 1000 ? timeoutMs : 20_000),
    });
    const raw = await response.text();
    if (!response.ok) {
      let message = `Gemini request failed (HTTP ${response.status}).`;
      try {
        const parsed = JSON.parse(raw) as GeminiResponse;
        if (parsed.error?.message) message = `Gemini: ${parsed.error.message.slice(0, 240)}`;
      } catch {
        // keep generic status message
      }
      return { ...fallback, warning: `${message} Used the built-in template instead.` };
    }
    const parsed = JSON.parse(raw) as GeminiResponse;
    const text = parsed.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
    if (!text.trim()) {
      return {
        ...fallback,
        warning: `Gemini returned an empty response${parsed.promptFeedback?.blockReason ? ` (${parsed.promptFeedback.blockReason})` : ""}. Used the built-in template instead.`,
      };
    }
    const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
    const payload = JSON.parse(cleaned) as { subject?: unknown; body?: unknown };
    const safe =
      typeof payload.subject === "string" && typeof payload.body === "string"
        ? ensureTemplateSafety(payload.subject, payload.body)
        : null;
    if (!safe) {
      return {
        ...fallback,
        warning: "Gemini returned an unusable or policy-unsafe template. Used the built-in template instead.",
      };
    }
    return {
      subject: safe.subject,
      body: safe.body,
      provider: "gemini",
      model: config.model,
      source: "gemini",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...fallback,
      warning: `Gemini call failed (${message.slice(0, 160)}). Used the built-in template instead.`,
    };
  }
}
