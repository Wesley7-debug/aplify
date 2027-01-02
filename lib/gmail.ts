import nodemailer from "nodemailer";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { nowIso, query, run, setSetting } from "@/lib/db";
import { suppressEmail } from "@/lib/suppressions";
import { normalizeEmailAddress, validateEmailSyntax } from "@/lib/verification/validate";
import { notify } from "@/lib/notifications";

/**
 * Sending and optional inbox sync use Gmail SMTP/IMAP App Passwords.
 *
 * The owner only needs a Gmail address and a 16-character Google App Password:
 * no Google Cloud project, OAuth client, or browser redirect is involved.
 * App Passwords are encrypted at rest with AES-256-GCM and are never returned
 * to the browser or written to logs.
 */

export const SMTP_HOST = "smtp.gmail.com";
export const IMAP_HOST = "imap.gmail.com";
export const SMTP_TLS_PORT = 465;
export const SMTP_STARTTLS_PORT = 587;

export type SmtpSecurity = "tls" | "starttls";
export type GmailErrorKind =
  | "auth"
  | "rate_limit"
  | "temporary"
  | "permanent"
  | "recipient"
  | "not_connected"
  | "config";

export class GmailError extends Error {
  constructor(
    readonly kind: GmailErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GmailError";
  }
}

export interface GmailAccountRow {
  id: string;
  email: string | null;
  app_password_enc: string | null;
  smtp_host: string;
  smtp_port: number;
  smtp_security: string;
  status: string;
  last_error: string | null;
  last_checked_at: string | null;
  last_sync_at: string | null;
  connected_at: string | null;
  updated_at: string;
}

export interface SmtpCredentials {
  email: string;
  appPassword: string;
  port: 465 | 587;
  security: SmtpSecurity;
}

export interface SmtpCredentialInput {
  email?: unknown;
  appPassword?: unknown;
  port?: unknown;
}

export async function getGmailAccount(): Promise<GmailAccountRow | null> {
  const rows = await query<GmailAccountRow>("SELECT * FROM gmail_accounts WHERE id = 'default' LIMIT 1");
  return rows[0] ?? null;
}

export function parseSmtpPort(value: unknown): { port: 465 | 587; security: SmtpSecurity } {
  if (value === undefined || value === null || value === "") {
    return { port: 465, security: "tls" };
  }
  const numeric = Number(value);
  if (numeric === 587) return { port: 587, security: "starttls" };
  if (numeric === 465) return { port: 465, security: "tls" };
  // Also accept an explicit security name from API clients.
  if (typeof value === "string" && value.trim().toLowerCase() === "starttls") {
    return { port: 587, security: "starttls" };
  }
  if (typeof value === "string" && value.trim().toLowerCase() === "tls") {
    return { port: 465, security: "tls" };
  }
  throw new GmailError("config", "SMTP port must be 465 (TLS) or 587 (STARTTLS).");
}

export function normalizeGmailEmail(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new GmailError("config", "Enter your Gmail address.");
  }
  const validated = validateEmailSyntax(value.trim());
  if (!validated.valid) {
    throw new GmailError("config", validated.reason ?? "Enter a valid Gmail address.");
  }
  return validated.normalized;
}

export function normalizeAppPassword(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new GmailError("config", "Enter the 16-character Google App Password.");
  }
  // Google displays App Passwords in four groups of four; strip spaces so the
  // owner can paste it exactly as shown. It is never echoed back or logged.
  const cleaned = value.replace(/\s+/g, "");
  if (!/^[a-zA-Z0-9]{16}$/.test(cleaned)) {
    throw new GmailError(
      "config",
      "Google App Passwords are 16 letters (no punctuation). Create one at https://myaccount.google.com/apppasswords.",
    );
  }
  return cleaned;
}

export function credentialsFromInput(input: SmtpCredentialInput): SmtpCredentials {
  const email = normalizeGmailEmail(input.email);
  const appPassword = normalizeAppPassword(input.appPassword);
  const { port, security } = parseSmtpPort(input.port);
  return { email, appPassword, port, security };
}

function hasSavedCredentials(account: GmailAccountRow | null): account is GmailAccountRow & {
  email: string;
  app_password_enc: string;
} {
  return Boolean(account?.email && account?.app_password_enc);
}

export async function getGmailPublicStatus() {
  const account = await getGmailAccount();
  return {
    configured: hasSavedCredentials(account),
    host: SMTP_HOST,
    imapHost: IMAP_HOST,
    account: account
      ? {
          email: account.email,
          status: account.status,
          smtpHost: account.smtp_host || SMTP_HOST,
          smtpPort: Number(account.smtp_port || SMTP_TLS_PORT),
          smtpSecurity: account.smtp_security || "tls",
          lastError: account.last_error,
          lastCheckedAt: account.last_checked_at,
          lastSyncAt: account.last_sync_at,
          connectedAt: account.connected_at,
        }
      : null,
  };
}

export async function disconnectGmail(): Promise<void> {
  const now = nowIso();
  await run(
    `INSERT INTO gmail_accounts (id, status, updated_at)
     VALUES ('default', 'disconnected', ?)
     ON CONFLICT(id) DO UPDATE SET
       email = NULL, app_password_enc = NULL, status = 'disconnected',
       last_error = NULL, connected_at = NULL, updated_at = excluded.updated_at`,
    [now],
  );
}

function createTransport(credentials: SmtpCredentials) {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: credentials.port,
    secure: credentials.security === "tls",
    requireTLS: credentials.security === "starttls",
    auth: {
      user: credentials.email,
      pass: credentials.appPassword,
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    tls: { minVersion: "TLSv1.2" },
  });
}

function fieldString(error: unknown, key: string): string {
  if (!error || typeof error !== "object") return "";
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function fieldNumber(error: unknown, key: string): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = Number((error as Record<string, unknown>)[key]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Classify Nodemailer/SMTP errors without ever including credentials. */
export function classifySmtpError(error: unknown): GmailError {
  if (error instanceof GmailError) return error;
  const code = fieldString(error, "code").toUpperCase();
  const responseCode = fieldNumber(error, "responseCode");
  const rawResponse = fieldString(error, "response");
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  const text = `${rawResponse} ${rawMessage}`.replace(/\s+/g, " ").trim();
  const message = text.slice(0, 500) || "Gmail SMTP request failed.";
  const lower = message.toLowerCase();

  if (
    code === "EAUTH" ||
    responseCode === 530 ||
    responseCode === 534 ||
    responseCode === 535 ||
    /authentication required|username and password not accepted|invalid login|application-specific password|app password|less secure|5\.7\.8|5\.7\.0 authentication/.test(lower)
  ) {
    return new GmailError("auth", message, responseCode);
  }

  if (
    responseCode === 421 ||
    /rate limit|sending limit|quota|too many|unusual|suspicious|try again later|4\.7\.|5\.4\.5|throttl/.test(lower)
  ) {
    return new GmailError("rate_limit", message, responseCode);
  }

  if (
    /user unknown|no such user|does not exist|recipient.*(?:not found|rejected|invalid|unavailable)|mailbox.*(?:not found|does not exist|unavailable)|address.*(?:not found|rejected|invalid)|5\.1\.(?:1|2|3|6|10)\b/.test(lower)
  ) {
    return new GmailError("recipient", message, responseCode);
  }

  if (
    /blocked|disabled|not allowed|denied|policy|spam|restriction|account.*(?:closed|suspended)|5\.7\./.test(lower)
  ) {
    return new GmailError("auth", message, responseCode);
  }

  if (
    code === "ECONNECTION" ||
    code === "ETIMEDOUT" ||
    code === "ESOCKET" ||
    code === "EDNS" ||
    code === "ECONNRESET" ||
    code === "EAI_AGAIN" ||
    code === "ECONNREFUSED" ||
    (responseCode !== undefined && responseCode >= 400 && responseCode < 500)
  ) {
    return new GmailError("temporary", message, responseCode);
  }

  return new GmailError("permanent", message, responseCode);
}

async function verifyCredentials(credentials: SmtpCredentials): Promise<void> {
  const transporter = createTransport(credentials);
  try {
    await transporter.verify();
  } catch (error) {
    throw classifySmtpError(error);
  } finally {
    transporter.close();
  }
}

/**
 * Save verified SMTP App Password credentials. Verification happens before
 * anything is persisted so an invalid password never replaces working creds.
 */
export async function saveGmailCredentials(input: SmtpCredentialInput) {
  const credentials = credentialsFromInput(input);
  await verifyCredentials(credentials);
  const now = nowIso();
  const encrypted = encryptSecret(credentials.appPassword);
  await run(
    `INSERT INTO gmail_accounts
      (id, email, app_password_enc, smtp_host, smtp_port, smtp_security, status,
       last_error, last_checked_at, connected_at, updated_at)
     VALUES ('default', ?, ?, ?, ?, ?, 'connected', NULL, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       email = excluded.email,
       app_password_enc = excluded.app_password_enc,
       smtp_host = excluded.smtp_host,
       smtp_port = excluded.smtp_port,
       smtp_security = excluded.smtp_security,
       status = 'connected',
       last_error = NULL,
       last_checked_at = excluded.last_checked_at,
       connected_at = COALESCE(gmail_accounts.connected_at, excluded.connected_at),
       updated_at = excluded.updated_at`,
    [
      credentials.email,
      encrypted,
      SMTP_HOST,
      credentials.port,
      credentials.security,
      now,
      now,
      now,
    ],
  );
  return getGmailPublicStatus();
}

export interface GmailConnectionTest {
  ok: boolean;
  email?: string | null;
  error?: string;
}

function hasInputCredentials(input: SmtpCredentialInput | undefined): boolean {
  if (!input) return false;
  const email = typeof input.email === "string" ? input.email.trim() : "";
  const password = typeof input.appPassword === "string" ? input.appPassword.trim() : "";
  return Boolean(email || password);
}

/**
 * Test either newly entered credentials (without saving) or the saved account.
 * Returns a friendly result instead of throwing so the dashboard can show it.
 */
export async function testGmailConnectivity(input?: SmtpCredentialInput): Promise<GmailConnectionTest> {
  const now = nowIso();
  if (hasInputCredentials(input)) {
    try {
      const credentials = credentialsFromInput(input ?? {});
      await verifyCredentials(credentials);
      return { ok: true, email: credentials.email };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  const account = await getGmailAccount();
  if (!hasSavedCredentials(account)) {
    return {
      ok: false,
      error: "Gmail is not connected. Enter your Gmail address and 16-character App Password first.",
    };
  }
  const appPassword = decryptSecret(account.app_password_enc);
  if (!appPassword) {
    return { ok: false, error: "Saved Gmail App Password cannot be decrypted. Re-enter credentials." };
  }
  try {
    const parsed = parseSmtpPort(account.smtp_port || account.smtp_security);
    await verifyCredentials({
      email: account.email,
      appPassword,
      port: parsed.port,
      security: parsed.security,
    });
    await run(
      `UPDATE gmail_accounts
       SET status = 'connected', last_error = NULL, last_checked_at = ?, updated_at = ?
       WHERE id = 'default'`,
      [now, now],
    );
    return { ok: true, email: account.email };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await run(
      `UPDATE gmail_accounts
       SET status = 'error', last_error = ?, last_checked_at = ?, updated_at = ?
       WHERE id = 'default'`,
      [message.slice(0, 500), now, now],
    );
    return { ok: false, error: message };
  }
}

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeHeader(value: string): string {
  const clean = sanitizeHeader(value);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function wrapBase64(value: string): string {
  return value.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

export interface OutgoingEmail {
  fromEmail: string;
  fromName?: string;
  to: string;
  subject: string;
  text: string;
  rfcMessageId: string;
  unsubscribeUrl?: string;
}

/** Pure RFC 5322/MIME builder retained for tests and diagnostics. */
export function buildMimeMessage(mail: OutgoingEmail): string {
  const messageId = sanitizeHeader(mail.rfcMessageId).replace(/^<|>$/g, "");
  const from = mail.fromName
    ? `${encodeHeader(mail.fromName)} <${sanitizeHeader(mail.fromEmail)}>`
    : sanitizeHeader(mail.fromEmail);
  const headers = [
    `From: ${from}`,
    `To: ${sanitizeHeader(mail.to)}`,
    `Subject: ${encodeHeader(mail.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  if (mail.unsubscribeUrl) {
    headers.push(`List-Unsubscribe: <${sanitizeHeader(mail.unsubscribeUrl)}>`);
    headers.push("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  }
  const body = wrapBase64(Buffer.from(mail.text, "utf8").toString("base64"));
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

async function resolveStoredCredentials(): Promise<{
  account: GmailAccountRow & { email: string; app_password_enc: string };
  credentials: SmtpCredentials;
}> {
  const account = await getGmailAccount();
  if (!hasSavedCredentials(account)) {
    throw new GmailError("not_connected", "Gmail is not connected.");
  }
  const appPassword = decryptSecret(account.app_password_enc);
  if (!appPassword) {
    throw new GmailError("auth", "Saved Gmail App Password cannot be decrypted. Re-enter credentials.");
  }
  const parsed = parseSmtpPort(account.smtp_port || account.smtp_security);
  return {
    account,
    credentials: {
      email: account.email,
      appPassword,
      port: parsed.port,
      security: parsed.security,
    },
  };
}

export async function sendGmailMessage(mail: OutgoingEmail): Promise<{ id: string; threadId: string }> {
  const { credentials } = await resolveStoredCredentials();
  const transport = createTransport(credentials);
  const messageId = sanitizeHeader(mail.rfcMessageId).replace(/^<|>$/g, "");
  const from = mail.fromName
    ? { name: sanitizeHeader(mail.fromName), address: credentials.email }
    : credentials.email;
  try {
    const info = await transport.sendMail({
      from,
      to: sanitizeHeader(mail.to),
      subject: sanitizeHeader(mail.subject),
      text: mail.text,
      messageId: `<${messageId}>`,
      headers: mail.unsubscribeUrl
        ? {
            "List-Unsubscribe": `<${sanitizeHeader(mail.unsubscribeUrl)}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          }
        : undefined,
    });
    const now = nowIso();
    await run(
      `UPDATE gmail_accounts
       SET status = 'connected', last_error = NULL, last_checked_at = COALESCE(last_checked_at, ?),
           updated_at = ?
       WHERE id = 'default'`,
      [now, now],
    );
    const returned = typeof info.messageId === "string" && info.messageId ? info.messageId : `<${messageId}>`;
    return { id: returned, threadId: "" };
  } catch (error) {
    const mapped = classifySmtpError(error);
    if (mapped.kind === "auth" || mapped.kind === "rate_limit") {
      const now = nowIso();
      await run(
        `UPDATE gmail_accounts
         SET status = 'error', last_error = ?, last_checked_at = ?, updated_at = ?
         WHERE id = 'default'`,
        [mapped.message.slice(0, 500), now, now],
      );
    }
    throw mapped;
  } finally {
    transport.close();
  }
}

export async function sendTestEmail(): Promise<{ ok: true; to: string; messageId: string }> {
  const { account } = await resolveStoredCredentials();
  const now = nowIso();
  const result = await sendGmailMessage({
    fromEmail: account.email,
    to: account.email,
    subject: "Aplify SMTP test email",
    text: [
      "This is a test email from Aplify.",
      "",
      "Your Gmail SMTP credentials work and Aplify can send outreach messages.",
      "",
      `Sent at: ${now}`,
      "You can safely ignore this message.",
    ].join("\n"),
    rfcMessageId: `test-${Date.now()}-${Math.random().toString(36).slice(2)}@aplify.local`,
  });
  return { ok: true, to: account.email, messageId: result.id };
}

function isBounceSender(email: string): boolean {
  const local = email.toLowerCase().split("@")[0] ?? "";
  return (
    local === "mailer-daemon" ||
    local === "mail-daemon" ||
    local.startsWith("mailer-daemon+") ||
    local === "postmaster" ||
    local.includes("mail-daemon")
  );
}

const OPT_OUT_PATTERN =
  /\b(unsubscribe|opt[\s-]?out|remove me|stop (?:emailing|contacting|messaging)|do not (?:contact|email|message)|don't (?:contact|email|message))\b/i;

/** Best-effort detection of an explicit opt-out request inside a reply. */
export function looksLikeOptOut(text: string): boolean {
  return OPT_OUT_PATTERN.test(text);
}

export type ReplyClassification =
  | "interested"
  | "not_interested"
  | "info_request"
  | "referral"
  | "out_of_office"
  | "unsubscribe"
  | "other";

/**
 * Conservative recipient-intent classification. The result is a review signal
 * for the owner; it never triggers an automatic AI reply.
 */
export function classifyReply(text: string): ReplyClassification {
  const value = (text ?? "").toLowerCase();
  if (looksLikeOptOut(value)) return "unsubscribe";
  if (
    /\b(out of (?:the )?office|automatic(?:al)? reply|auto[\s-]?reply|on (?:annual )?leave|away from (?:the )?office|vacation reply|currently out)\b/i.test(
      value,
    )
  ) {
    return "out_of_office";
  }
  if (
    /\b(not interested|no thanks|no thank you|don't contact|do not contact|not a (?:good )?fit|not right now|please stop|decline)\b/i.test(
      value,
    )
  ) {
    return "not_interested";
  }
  if (
    /\b(please contact|reach out to|forward(?:ing|ed)? (?:this|to)|cc(?:'d|ing)?|my colleague|our (?:manager|director|team)|the person (?:in charge|responsible)|copied)\b/i.test(
      value,
    )
  ) {
    return "referral";
  }
  if (
    /\b(send (?:me )?(?:more )?(?:information|info|details|brochure|pricing|rates)|more information|more details|what do you offer|how does (?:it|this) work|can you (?:share|send)|request (?:a )?quote|pricing|cost estimate)\b/i.test(
      value,
    )
  ) {
    return "info_request";
  }
  if (
    /\b(interested|schedule (?:a )?(?:call|meeting|demo)|book (?:a )?call|happy to (?:chat|talk|discuss)|let'?s (?:talk|chat|connect)|would love to|looking forward to (?:hearing|talking))\b/i.test(
      value,
    )
  ) {
    return "interested";
  }
  return "other";
}

export interface GmailSyncSummary {
  skipped: boolean;
  reason?: string;
  bounced: number;
  replies: number;
  scanned: number;
}

interface DecodedInboxMessage {
  fromEmail: string;
  subject: string;
  text: string;
  messageId: string | null;
}

async function openImap(credentials: SmtpCredentials) {
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: IMAP_HOST,
    port: 993,
    secure: true,
    auth: { user: credentials.email, pass: credentials.appPassword },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 45_000,
    tls: { minVersion: "TLSv1.2" },
  });
  client.on("error", () => {
    // Suppress unhandled EventEmitter errors; operations below surface details.
  });
  await client.connect();
  return client;
}

async function closeImap(client: { logout: () => Promise<void> }) {
  try {
    await client.logout();
  } catch {
    // best effort
  }
}

async function decodeMessage(source: unknown): Promise<DecodedInboxMessage | null> {
  if (!source) return null;
  const { simpleParser } = await import("mailparser");
  const buffer = Buffer.isBuffer(source)
    ? source
    : typeof source === "string"
      ? Buffer.from(source, "utf8")
      : Buffer.from(source as Uint8Array);
  const parsed = await simpleParser(buffer);
  const fromEmail = normalizeEmailAddress(parsed.from?.value?.[0]?.address ?? "");
  const html = typeof parsed.html === "string" ? parsed.html.replace(/<[^>]+>/g, " ") : "";
  return {
    fromEmail,
    subject: parsed.subject ?? "",
    text: `${parsed.subject ?? ""}\n${parsed.text ?? ""}\n${html}`,
    messageId: parsed.messageId ?? null,
  };
}

async function findSentMailbox(client: {
  list: () => Promise<Array<{ path: string; specialUse?: string; name?: string }>>;
}): Promise<string> {
  try {
    const folders = await client.list();
    const sent = folders.find(
      (folder) =>
        folder.specialUse?.toLowerCase() === "\\sent" ||
        /^\[gmail\]\/sent mail$/i.test(folder.path) ||
        /sent/i.test(folder.name ?? ""),
    );
    if (sent?.path) return sent.path;
  } catch {
    // fall through to the standard Gmail sent folder path
  }
  return "[Gmail]/Sent Mail";
}

/**
 * Check Gmail's Sent Mail for an RFC Message-ID. Returns `null` when IMAP is
 * unavailable so callers can choose a conservative no-resend path.
 */
export async function findGmailMessageByRfcId(
  rfcMessageId: string,
): Promise<{ id: string; threadId: string } | null> {
  let credentials: SmtpCredentials;
  try {
    credentials = (await resolveStoredCredentials()).credentials;
  } catch {
    return null;
  }
  const clean = sanitizeHeader(rfcMessageId).replace(/^<|>$/g, "");
  if (!clean) return null;
  let client: Awaited<ReturnType<typeof openImap>> | null = null;
  try {
    client = await openImap(credentials);
    const mailbox = await findSentMailbox(client);
    await client.mailboxOpen(mailbox, { readOnly: true });
    const uids = await client.search({ header: { "message-id": `<${clean}>` } }, { uid: true });
    if (!uids || uids.length === 0) return null;
    return { id: `<${clean}>`, threadId: "" };
  } catch {
    return null;
  } finally {
    if (client) await closeImap(client);
  }
}

/**
 * Scan recent Gmail inbox mail for bounce notifications and replies using
 * IMAP with the same App Password. Requires IMAP enabled in Gmail settings;
 * failures are reported as skipped so SMTP sending is unaffected.
 */
export async function syncGmailActivity(): Promise<GmailSyncSummary> {
  const account = await getGmailAccount();
  if (!account || account.status === "disconnected" || !hasSavedCredentials(account)) {
    return { skipped: true, reason: "Gmail not connected", bounced: 0, replies: 0, scanned: 0 };
  }
  const appPassword = decryptSecret(account.app_password_enc);
  if (!appPassword) {
    return {
      skipped: true,
      reason: "Saved Gmail App Password cannot be decrypted. Re-enter credentials.",
      bounced: 0,
      replies: 0,
      scanned: 0,
    };
  }
  const parsedPort = parseSmtpPort(account.smtp_port || account.smtp_security);
  const credentials: SmtpCredentials = {
    email: account.email,
    appPassword,
    port: parsedPort.port,
    security: parsedPort.security,
  };
  const now = nowIso();
  let bounced = 0;
  let replies = 0;
  let scanned = 0;

  const sentRows = await query<{
    email: string;
    business_key: string;
    status: string;
    campaign_id: string | null;
    gmail_message_id: string | null;
    gmail_thread_id: string | null;
  }>(
    `SELECT email, business_key, status, campaign_id, gmail_message_id, gmail_thread_id
     FROM outreach_history WHERE sent_at IS NOT NULL AND sent_at >= ?`,
    [new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()],
  );
  const sentEmails = new Set(sentRows.map((row) => row.email));
  const sentByEmail = new Map(sentRows.map((row) => [row.email, row]));

  let client: Awaited<ReturnType<typeof openImap>> | null = null;
  try {
    client = await openImap(credentials);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const mapped = classifySmtpError(error);
    // Authentication failure is actionable; other failures (for example IMAP
    // disabled) should not stop SMTP sending or trigger a safety hold.
    await run(
      "UPDATE gmail_accounts SET last_error = ?, updated_at = ? WHERE id = 'default'",
      [`Inbox sync unavailable: ${message}`.slice(0, 500), now],
    );
    if (mapped.kind === "auth") {
      throw new GmailError("auth", `Gmail IMAP authentication failed: ${message}`);
    }
    return {
      skipped: true,
      reason: `Gmail inbox sync unavailable: ${message}`,
      bounced: 0,
      replies: 0,
      scanned: 0,
    };
  }

  try {
    const inbox = await client.mailboxOpen("INBOX", { readOnly: true });
    if (inbox.exists > 0) {
      const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      const uids = await client.search({ since }, { uid: true });
      if (uids && uids.length > 0) {
        const recent = uids.slice(-80);
        for await (const message of client.fetch(recent, { uid: true, source: true }, { uid: true })) {
          scanned += 1;
          const decoded = await decodeMessage(message.source);
          if (!decoded) continue;
          const from = decoded.fromEmail;
          const subject = decoded.subject;
          const isBounce =
            isBounceSender(from) ||
            /delivery status notification|undeliverable|mail delivery failed|delivery failure/i.test(subject);

          if (isBounce) {
            const failedRecipients = new Set<string>();
            for (const match of decoded.text.matchAll(/Final-Recipient:\s*rfc822;\s*<?([^\s>]+@[^\s>]+)>?/gi)) {
              failedRecipients.add(normalizeEmailAddress(match[1]));
            }
            for (const match of decoded.text.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi)) {
              const email = normalizeEmailAddress(match[0]);
              if (sentEmails.has(email)) failedRecipients.add(email);
            }
            for (const email of failedRecipients) {
              if (!sentEmails.has(email)) continue;
              const updated = await run(
                `UPDATE outreach_history
                 SET status = 'bounced', bounced_at = COALESCE(bounced_at, ?),
                     error = COALESCE(error, ?), updated_at = ?
                 WHERE email = ? AND status IN ('sent', 'replied')`,
                [now, subject.slice(0, 300), now, email],
              );
              if (updated > 0) {
                bounced += 1;
                await suppressEmail({
                  email,
                  reason: "hard_bounce",
                  businessKey: sentByEmail.get(email)?.business_key ?? null,
                  source: "gmail_dsn",
                  note: subject.slice(0, 200),
                });
                await run(
                  "UPDATE outreach_messages SET status = 'skipped', error = 'recipient bounced', updated_at = ? WHERE email = ? AND status IN ('queued', 'retry')",
                  [now, email],
                );
                await run(
                  "UPDATE leads SET status = 'invalid', email_status = 'invalid', outreach_status = 'bounced', bounced_at = COALESCE(bounced_at, ?), verification_provider = 'delivery_bounce', verification_outcome = 'hard_bounce', updated_at = ? WHERE email = ?",
                  [now, now, email],
                );
              }
            }
            continue;
          }

          if (
            !from ||
            from === credentials.email.toLowerCase() ||
            !sentEmails.has(from)
          ) {
            continue;
          }
          const targetRow = sentByEmail.get(from);
          const target = {
            email: from,
            businessKey: targetRow?.business_key ?? null,
            campaignId: targetRow?.campaign_id ?? null,
            status: targetRow?.status ?? "",
          };
          if (!targetRow || !["sent", "replied"].includes(targetRow.status)) continue;
          const classification = classifyReply(decoded.text);
          const excerpt = decoded.text
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 300);
          const isOptOut = classification === "unsubscribe" || looksLikeOptOut(decoded.text);
          const effectiveClassification: ReplyClassification = isOptOut ? "unsubscribe" : classification;
          const updated = await run(
            `UPDATE outreach_history
             SET status = 'replied', replied_at = COALESCE(replied_at, ?),
                 reply_classification = ?, reply_excerpt = ?, updated_at = ?
             WHERE email = ? AND status = 'sent'`,
            [now, effectiveClassification, excerpt || null, now, target.email],
          );
          const isNewReply = updated > 0;
          if (updated > 0) replies += 1;
          if (isNewReply) {
            // Pause any follow-ups immediately once a human replies.
            await run(
              `UPDATE outreach_messages
               SET status = 'skipped', error = 'recipient replied; follow-ups paused', updated_at = ?
               WHERE email = ? AND status IN ('queued', 'retry')`,
              [now, target.email],
            );
            await run(
              `UPDATE leads
               SET status = 'active', email_status = 'valid', confidence = 'high',
                   verification_provider = 'delivery_reply', verification_outcome = 'recipient_replied',
                   verified_at = COALESCE(verified_at, ?),
                   reply_status = 'replied', reply_classification = ?, reply_at = COALESCE(reply_at, ?),
                   outreach_status = 'replied', updated_at = ?
               WHERE email = ?`,
              [now, effectiveClassification, now, now, target.email],
            );
          }
          if (isOptOut) {
            await suppressEmail({
              email: target.email,
              reason: "unsubscribe",
              businessKey: target.businessKey,
              source: "gmail_reply",
              note: "Recipient requested an opt-out in a reply.",
              optOut: true,
            });
          } else if (
            isNewReply &&
            targetRow.status === "sent" &&
            ["interested", "info_request", "referral"].includes(effectiveClassification)
          ) {
            await notify({
              type: "qualified_reply",
              level: "info",
              title: `Qualified reply (${effectiveClassification.replace("_", " ")})`,
              message: `${from} replied to campaign ${target.campaignId ?? "unknown"}: ${excerpt || subject}`,
              dedupeKey: `reply:${from}:${effectiveClassification}`,
              data: {
                email: from,
                businessKey: target.businessKey,
                campaignId: target.campaignId,
                classification: effectiveClassification,
                excerpt,
              },
            });
          }
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await run(
      "UPDATE gmail_accounts SET last_error = ?, updated_at = ? WHERE id = 'default'",
      [`Inbox sync unavailable: ${message}`.slice(0, 500), now],
    );
    return {
      skipped: true,
      reason: `Gmail inbox sync unavailable: ${message}`,
      bounced,
      replies,
      scanned,
    };
  } finally {
    if (client) await closeImap(client);
  }

  await run(
    `UPDATE gmail_accounts
     SET last_sync_at = ?, last_error = CASE WHEN status = 'error' THEN last_error ELSE NULL END,
         updated_at = ?
     WHERE id = 'default'`,
    [now, now],
  );
  await setSetting("last_gmail_sync_at", now);
  return { skipped: false, bounced, replies, scanned };
}

export async function getGmailSyncStatus(): Promise<{
  lastSyncAt: string | null;
  lastError: string | null;
  status: string;
}> {
  const account = await getGmailAccount();
  return {
    lastSyncAt: account?.last_sync_at ?? null,
    lastError: account?.last_error ?? null,
    status: account?.status ?? "disconnected",
  };
}
