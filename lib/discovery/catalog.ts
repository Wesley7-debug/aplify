/**
 * Legitimate discovery catalogue: countries grouped by region for configurable
 * worldwide prospecting. No paid API is implied; each source is either a local
 * Overture parquet slice or the public OpenStreetMap Overpass API.
 */

export interface CountryOption {
  name: string;
  code: string;
  region: "Africa" | "Europe" | "North America" | "South America" | "Asia" | "Oceania";
}

export const REGIONS = [
  "Africa",
  "Europe",
  "North America",
  "South America",
  "Asia",
  "Oceania",
] as const;

export const COUNTRIES: CountryOption[] = [
  { name: "Nigeria", code: "NG", region: "Africa" },
  { name: "South Africa", code: "ZA", region: "Africa" },
  { name: "Kenya", code: "KE", region: "Africa" },
  { name: "Ghana", code: "GH", region: "Africa" },
  { name: "Egypt", code: "EG", region: "Africa" },
  { name: "Morocco", code: "MA", region: "Africa" },
  { name: "United Kingdom", code: "GB", region: "Europe" },
  { name: "Ireland", code: "IE", region: "Europe" },
  { name: "Germany", code: "DE", region: "Europe" },
  { name: "France", code: "FR", region: "Europe" },
  { name: "Netherlands", code: "NL", region: "Europe" },
  { name: "Spain", code: "ES", region: "Europe" },
  { name: "Italy", code: "IT", region: "Europe" },
  { name: "Portugal", code: "PT", region: "Europe" },
  { name: "Poland", code: "PL", region: "Europe" },
  { name: "Switzerland", code: "CH", region: "Europe" },
  { name: "Sweden", code: "SE", region: "Europe" },
  { name: "United States", code: "US", region: "North America" },
  { name: "Canada", code: "CA", region: "North America" },
  { name: "Mexico", code: "MX", region: "North America" },
  { name: "Costa Rica", code: "CR", region: "North America" },
  { name: "Brazil", code: "BR", region: "South America" },
  { name: "Argentina", code: "AR", region: "South America" },
  { name: "Colombia", code: "CO", region: "South America" },
  { name: "Peru", code: "PE", region: "South America" },
  { name: "Chile", code: "CL", region: "South America" },
  { name: "India", code: "IN", region: "Asia" },
  { name: "Singapore", code: "SG", region: "Asia" },
  { name: "Japan", code: "JP", region: "Asia" },
  { name: "South Korea", code: "KR", region: "Asia" },
  { name: "Malaysia", code: "MY", region: "Asia" },
  { name: "Indonesia", code: "ID", region: "Asia" },
  { name: "Philippines", code: "PH", region: "Asia" },
  { name: "United Arab Emirates", code: "AE", region: "Asia" },
  { name: "Saudi Arabia", code: "SA", region: "Asia" },
  { name: "Turkey", code: "TR", region: "Asia" },
  { name: "Australia", code: "AU", region: "Oceania" },
  { name: "New Zealand", code: "NZ", region: "Oceania" },
];

export const BULK_COUNTRIES = COUNTRIES.map(({ name, code }) => ({ name, code }));

export function findCountry(value: string): CountryOption | null {
  const needle = (value ?? "").trim();
  if (!needle) return null;
  const upper = needle.toUpperCase();
  return (
    COUNTRIES.find(
      (country) => country.code === upper || country.name.toLowerCase() === needle.toLowerCase(),
    ) ?? null
  );
}

export function countryNameForCode(code: string): string {
  const upper = (code ?? "").trim().toUpperCase();
  return COUNTRIES.find((country) => country.code === upper)?.name ?? upper;
}

export function parseJsonStringArray(value: string | null | undefined, fallback: string[]): string[] {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    const clean = parsed.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
    return clean.length > 0 ? clean : fallback;
  } catch {
    return fallback;
  }
}

export function countryForIso(code: string, name?: string | null): { name: string; code: string } {
  const upper = (code ?? "").trim().toUpperCase();
  if (upper) return { name: countryNameForCode(upper), code: upper };
  const cleaned = (name ?? "").trim();
  const found = findCountry(cleaned);
  return found ? { name: found.name, code: found.code } : { name: cleaned || "Unknown", code: "" };
}
