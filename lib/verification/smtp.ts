import net from "node:net";
import { randomBytes } from "node:crypto";

/**
 * Best-effort SMTP RCPT verification.
 *
 * This is a signal, not proof: many providers accept all recipients
 * (catch-all), block port 25, greylist, or conceal mailbox status. The caller
 * treats "unknown", "catch_all" and "blocked" as NOT high-confidence.
 */

export type SmtpProbeOutcome =
  | "accepted"
  | "rejected"
  | "catch_all"
  | "temp_failure"
  | "unknown"
  | "blocked";

export interface SmtpProbeResult {
  outcome: SmtpProbeOutcome;
  host: string | null;
  code: number | null;
  response: string | null;
  catchAllTested: boolean;
  catchAllAccepted: boolean;
  error: string | null;
}

export interface SmtpProbeOptions {
  email: string;
  mxHosts: string[];
  heloDomain?: string;
  fromAddress?: string;
  timeoutMs?: number;
  port?: number;
  testCatchAll?: boolean;
}

interface SmtpSession {
  read(): Promise<{ code: number; text: string }>;
  send(line: string): Promise<{ code: number; text: string }>;
  close(): void;
}

function connectSmtp(host: string, port: number, timeoutMs: number): Promise<SmtpSession> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buffer = "";
    let waiters: Array<(line: string) => void> = [];
    let closed = false;
    const lines: string[] = [];

    const flush = () => {
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        let line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        // A complete SMTP reply ends with "NNN " (space) rather than "NNN-".
        while (/^\d{3}-/.test(line) && buffer.includes("\n")) {
          const nextIndex = buffer.indexOf("\n");
          line += `\n${buffer.slice(0, nextIndex).replace(/\r$/, "")}`;
          buffer = buffer.slice(nextIndex + 1);
        }
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else lines.push(line);
        index = buffer.indexOf("\n");
      }
    };

    const fail = (error: Error) => {
      if (closed) return;
      closed = true;
      socket.destroy();
      const pending = waiters;
      waiters = [];
      for (const waiter of pending) waiter("421 connection closed");
      reject(error);
    };

    socket.setTimeout(timeoutMs, () => fail(new Error("SMTP timeout")));
    socket.on("error", (error) => fail(error));
    socket.on("close", () => {
      closed = true;
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      flush();
    });
    socket.once("connect", () => {
      const readReply = (): Promise<string> => {
        if (lines.length > 0) return Promise.resolve(lines.shift() as string);
        if (closed) return Promise.resolve("421 connection closed");
        return new Promise((resolve) => {
          waiters.push(resolve);
        });
      };

      const session: SmtpSession = {
        read() {
          return readReply().then(parseReply);
        },
        send(line: string) {
          if (closed) return Promise.resolve({ code: 421, text: "connection closed" });
          try {
            socket.write(`${line}\r\n`);
          } catch (error) {
            return Promise.resolve({ code: 421, text: error instanceof Error ? error.message : "write error" });
          }
          return readReply().then(parseReply);
        },
        close() {
          if (closed) return;
          try {
            socket.end("QUIT\r\n");
          } catch {
            // ignore
          }
          closed = true;
          socket.destroy();
        },
      };

      resolve(session);
    });
  });
}

function parseReply(raw: string): { code: number; text: string } {
  const first = raw.split("\n")[0] ?? "";
  const match = first.match(/^(\d{3})/);
  return { code: match ? Number(match[1]) : 0, text: raw.replace(/\s+/g, " ").trim().slice(0, 300) };
}

function randomLocal(): string {
  return `aplify-verify-${randomBytes(6).toString("hex")}`;
}

async function probeHost(
  host: string,
  email: string,
  options: Required<Pick<SmtpProbeOptions, "timeoutMs" | "port" | "heloDomain" | "fromAddress" | "testCatchAll">>,
): Promise<SmtpProbeResult> {
  const base: SmtpProbeResult = {
    outcome: "unknown",
    host,
    code: null,
    response: null,
    catchAllTested: false,
    catchAllAccepted: false,
    error: null,
  };
  let session: SmtpSession | null = null;
  try {
    session = await connectSmtp(host, options.port, options.timeoutMs);
    const greeting = await session.read();
    if (greeting.code !== 220) {
      return { ...base, outcome: "blocked", code: greeting.code, response: greeting.text };
    }
    let ehlo = await session.send(`EHLO ${options.heloDomain}`);
    if (ehlo.code !== 250) {
      // Fall back to HELO for older servers.
      const helo = await session.send(`HELO ${options.heloDomain}`);
      if (helo.code !== 250) {
        return { ...base, outcome: "blocked", code: helo.code, response: helo.text };
      }
      ehlo = helo;
    }
    const mailFrom = await session.send(`MAIL FROM:<${options.fromAddress}>`);
    if (mailFrom.code !== 250) {
      return { ...base, outcome: mailFrom.code >= 500 ? "blocked" : "temp_failure", code: mailFrom.code, response: mailFrom.text };
    }
    const rcpt = await session.send(`RCPT TO:<${email}>`);
    if (rcpt.code === 250 || rcpt.code === 251 || rcpt.code === 252) {
      const result: SmtpProbeResult = {
        ...base,
        outcome: "accepted",
        code: rcpt.code,
        response: rcpt.text,
      };
      if (options.testCatchAll) {
        const randomEmail = `${randomLocal()}@${email.split("@")[1]}`;
        const fake = await session.send(`RCPT TO:<${randomEmail}>`);
        result.catchAllTested = true;
        if (fake.code === 250 || fake.code === 251 || fake.code === 252) {
          result.catchAllAccepted = true;
          result.outcome = "catch_all";
          result.response = `target: ${rcpt.text}; catch-all probe: ${fake.text}`;
        }
      }
      return result;
    }
    if (rcpt.code === 550 || rcpt.code === 551 || rcpt.code === 552 || rcpt.code === 553 || rcpt.code === 554) {
      return { ...base, outcome: "rejected", code: rcpt.code, response: rcpt.text };
    }
    if (rcpt.code === 450 || rcpt.code === 451 || rcpt.code === 452 || rcpt.code === 421) {
      return { ...base, outcome: "temp_failure", code: rcpt.code, response: rcpt.text };
    }
    return { ...base, outcome: "unknown", code: rcpt.code, response: rcpt.text };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      outcome: /timeout/i.test(message) ? "unknown" : "blocked",
      error: message,
    };
  } finally {
    session?.close();
  }
}

export async function probeMailbox(options: SmtpProbeOptions): Promise<SmtpProbeResult> {
  const hosts = options.mxHosts.map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (hosts.length === 0) {
    return {
      outcome: "blocked",
      host: null,
      code: null,
      response: null,
      catchAllTested: false,
      catchAllAccepted: false,
      error: "No MX hosts to probe.",
    };
  }
  const baseOptions = {
    timeoutMs: options.timeoutMs ?? 8_000,
    port: options.port ?? Number(process.env.SMTP_VERIFY_PORT || 25),
    heloDomain: options.heloDomain ?? process.env.SMTP_HELO_DOMAIN ?? "mail.aplify.local",
    fromAddress: options.fromAddress ?? process.env.SMTP_PROBE_FROM ?? "verify@aplify.local",
    testCatchAll: options.testCatchAll ?? true,
  };

  let last: SmtpProbeResult | null = null;
  for (const host of hosts.slice(0, 3)) {
    const result = await probeHost(host, options.email, baseOptions);
    last = result;
    if (["accepted", "rejected", "catch_all"].includes(result.outcome)) return result;
    // If one MX host is unreachable, try the next; a 4xx temp failure is final for this attempt.
    if (result.outcome === "temp_failure") return result;
  }
  return (
    last ?? {
      outcome: "unknown",
      host: null,
      code: null,
      response: null,
      catchAllTested: false,
      catchAllAccepted: false,
      error: "No SMTP host answered.",
    }
  );
}
