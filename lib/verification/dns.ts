/**
 * DNS-over-HTTPS lookups used by both verification stages independently.
 * UDP/53 is often blocked on serverless hosts, so Cloudflare and Google DoH
 * endpoints are attempted in order. No shared cache is used between stages.
 */

export interface DnsRecord {
  type: number;
  name: string;
  data: string;
  ttl?: number;
}

export interface DohAnswer {
  status: number;
  records: DnsRecord[];
}

export interface MxRecord {
  host: string;
  priority: number;
}

export interface DomainDnsResult {
  mx: MxRecord[];
  nullMx: boolean;
  a: string[];
  aaaa: string[];
  status: number | null;
  error: string | null;
}

export type DnsQueryType = "MX" | "A" | "AAAA" | "TXT" | "CNAME";

export interface DnsResolver {
  resolve(name: string, type: DnsQueryType): Promise<DohAnswer | null>;
}

const DOH_PROVIDERS = [
  (name: string, type: string) =>
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
  (name: string, type: string) =>
    `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`,
];

interface RawDohResponse {
  Status?: number;
  Answer?: Array<{ type?: number; name?: string; data?: string; TTL?: number }>;
}

export const defaultDnsResolver: DnsResolver = {
  async resolve(name: string, type: DnsQueryType): Promise<DohAnswer | null> {
    for (const provider of DOH_PROVIDERS) {
      try {
        const response = await fetch(provider(name, type), {
          headers: {
            Accept: "application/dns-json",
            "User-Agent": "AplifyVerifier/2.0",
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) continue;
        const payload = (await response.json()) as RawDohResponse;
        if (typeof payload.Status !== "number") continue;
        const records = (payload.Answer ?? [])
          .filter((answer) => typeof answer.data === "string")
          .map((answer) => ({
            type: Number(answer.type ?? 0),
            name: String(answer.name ?? name),
            data: String(answer.data),
            ttl: typeof answer.TTL === "number" ? answer.TTL : undefined,
          }));
        return { status: payload.Status, records };
      } catch {
        // try next provider
      }
    }
    return null;
  },
};

function parseMx(records: DnsRecord[]): { mx: MxRecord[]; nullMx: boolean } {
  const mx: MxRecord[] = [];
  let nullMx = false;
  for (const record of records) {
    if (record.type !== 15) continue;
    const parts = record.data.trim().split(/\s+/);
    const target = (parts.length > 1 ? parts[1] : parts[0])?.replace(/\.$/, "").toLowerCase() ?? "";
    const priority = Number(parts.length > 1 ? parts[0] : 10);
    if (!target || target === ".") {
      nullMx = true;
      continue;
    }
    mx.push({ host: target, priority: Number.isFinite(priority) ? priority : 10 });
  }
  mx.sort((a, b) => a.priority - b.priority || a.host.localeCompare(b.host));
  return { mx, nullMx };
}

export async function lookupDomainDns(
  domain: string,
  resolver: DnsResolver = defaultDnsResolver,
): Promise<DomainDnsResult> {
  const clean = domain.toLowerCase().replace(/\.$/, "");
  const [mxAnswer, aAnswer, aaaaAnswer] = await Promise.all([
    resolver.resolve(clean, "MX"),
    resolver.resolve(clean, "A"),
    resolver.resolve(clean, "AAAA"),
  ]);

  const reached = Boolean(mxAnswer || aAnswer || aaaaAnswer);
  if (!reached) {
    return { mx: [], nullMx: false, a: [], aaaa: [], status: null, error: "DNS lookup unavailable" };
  }
  const status = mxAnswer?.status ?? aAnswer?.status ?? aaaaAnswer?.status ?? null;
  const { mx, nullMx } = parseMx(mxAnswer?.records ?? []);
  const a = (aAnswer?.records ?? []).filter((r) => r.type === 1).map((r) => r.data);
  const aaaa = (aaaaAnswer?.records ?? []).filter((r) => r.type === 28).map((r) => r.data);
  return { mx, nullMx, a, aaaa, status, error: null };
}
