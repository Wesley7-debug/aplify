/**
 * Discovery targets used by the rotating OSM daily discovery job and seed
 * scripts. Keep this module free of Node-only imports so it stays portable.
 */

export interface CrawlPlace {
  /** Stable key used in the cursor and stored as the business city. */
  name: string;
  city: string;
  region: string;
  country: string;
  /** [south, west, north, east] */
  bbox: [number, number, number, number];
}

export const CRAWL_PLACES: CrawlPlace[] = [
  {
    name: "Lagos",
    city: "Lagos",
    region: "Lagos",
    country: "Nigeria",
    bbox: [6.4, 3.2, 6.7, 3.65],
  },
  {
    name: "Abuja",
    city: "Abuja",
    region: "Federal Capital Territory",
    country: "Nigeria",
    bbox: [8.95, 7.35, 9.15, 7.55],
  },
  {
    name: "Port Harcourt",
    city: "Port Harcourt",
    region: "Rivers",
    country: "Nigeria",
    bbox: [4.74, 6.92, 4.88, 7.08],
  },
  {
    name: "Ibadan",
    city: "Ibadan",
    region: "Oyo",
    country: "Nigeria",
    bbox: [7.3, 3.82, 7.48, 4.0],
  },
  {
    name: "Kano",
    city: "Kano",
    region: "Kano",
    country: "Nigeria",
    bbox: [11.93, 8.44, 12.08, 8.6],
  },
  {
    name: "Benin City",
    city: "Benin City",
    region: "Edo",
    country: "Nigeria",
    bbox: [6.28, 5.55, 6.4, 5.7],
  },
  {
    name: "Enugu",
    city: "Enugu",
    region: "Enugu",
    country: "Nigeria",
    bbox: [6.4, 7.45, 6.5, 7.55],
  },
  {
    name: "Kaduna",
    city: "Kaduna",
    region: "Kaduna",
    country: "Nigeria",
    bbox: [10.47, 7.38, 10.58, 7.5],
  },
  {
    name: "Jos",
    city: "Jos",
    region: "Plateau",
    country: "Nigeria",
    bbox: [9.87, 8.83, 9.96, 8.93],
  },
  {
    name: "Ilorin",
    city: "Ilorin",
    region: "Kwara",
    country: "Nigeria",
    bbox: [8.45, 4.5, 8.55, 4.62],
  },
  {
    name: "Abeokuta",
    city: "Abeokuta",
    region: "Ogun",
    country: "Nigeria",
    bbox: [7.12, 3.3, 7.2, 3.4],
  },
  {
    name: "Onitsha",
    city: "Onitsha",
    region: "Anambra",
    country: "Nigeria",
    bbox: [6.1, 6.75, 6.18, 6.85],
  },
  {
    name: "Uyo",
    city: "Uyo",
    region: "Akwa Ibom",
    country: "Nigeria",
    bbox: [5.0, 7.88, 5.08, 7.98],
  },
  {
    name: "Calabar",
    city: "Calabar",
    region: "Cross River",
    country: "Nigeria",
    bbox: [4.92, 8.28, 5.0, 8.38],
  },
  {
    name: "Warri",
    city: "Warri",
    region: "Delta",
    country: "Nigeria",
    bbox: [5.5, 5.7, 5.58, 5.8],
  },
  {
    name: "Owerri",
    city: "Owerri",
    region: "Imo",
    country: "Nigeria",
    bbox: [5.46, 7.0, 5.52, 7.08],
  },
  {
    name: "Akure",
    city: "Akure",
    region: "Ondo",
    country: "Nigeria",
    bbox: [7.22, 5.16, 7.3, 5.25],
  },
  {
    name: "Zaria",
    city: "Zaria",
    region: "Kaduna",
    country: "Nigeria",
    bbox: [11.04, 7.65, 11.12, 7.75],
  },
  {
    name: "Osogbo",
    city: "Osogbo",
    region: "Osun",
    country: "Nigeria",
    bbox: [7.74, 4.52, 7.8, 4.6],
  },
  {
    name: "Makurdi",
    city: "Makurdi",
    region: "Benue",
    country: "Nigeria",
    bbox: [7.7, 8.5, 7.76, 8.58],
  },
  // United States
  { name: "New York", city: "New York", region: "New York", country: "United States", bbox: [40.55, -74.15, 40.92, -73.7] },
  { name: "Los Angeles", city: "Los Angeles", region: "California", country: "United States", bbox: [33.7, -118.68, 34.34, -118.15] },
  { name: "Chicago", city: "Chicago", region: "Illinois", country: "United States", bbox: [41.64, -87.95, 42.03, -87.52] },
  { name: "Houston", city: "Houston", region: "Texas", country: "United States", bbox: [29.52, -95.79, 30.11, -95.01] },
  { name: "Miami", city: "Miami", region: "Florida", country: "United States", bbox: [25.55, -80.5, 25.98, -80.11] },
  { name: "Atlanta", city: "Atlanta", region: "Georgia", country: "United States", bbox: [33.62, -84.55, 33.89, -84.28] },
  { name: "Dallas", city: "Dallas", region: "Texas", country: "United States", bbox: [32.58, -97.04, 33.02, -96.55] },
  { name: "Phoenix", city: "Phoenix", region: "Arizona", country: "United States", bbox: [33.29, -112.32, 33.83, -111.92] },
  { name: "Philadelphia", city: "Philadelphia", region: "Pennsylvania", country: "United States", bbox: [39.86, -75.28, 40.14, -74.95] },
  { name: "San Antonio", city: "San Antonio", region: "Texas", country: "United States", bbox: [29.28, -98.7, 29.65, -98.32] },
  // United Kingdom
  { name: "London", city: "London", region: "England", country: "United Kingdom", bbox: [51.28, -0.51, 51.7, 0.33] },
  { name: "Birmingham", city: "Birmingham", region: "England", country: "United Kingdom", bbox: [52.38, -2.03, 52.61, -1.71] },
  { name: "Manchester", city: "Manchester", region: "England", country: "United Kingdom", bbox: [53.39, -2.36, 53.55, -2.15] },
  { name: "Leeds", city: "Leeds", region: "England", country: "United Kingdom", bbox: [53.72, -1.68, 53.87, -1.43] },
  { name: "Glasgow", city: "Glasgow", region: "Scotland", country: "United Kingdom", bbox: [55.78, -4.42, 55.93, -4.12] },
  { name: "Liverpool", city: "Liverpool", region: "England", country: "United Kingdom", bbox: [53.34, -3.08, 53.48, -2.81] },
  { name: "Bristol", city: "Bristol", region: "England", country: "United Kingdom", bbox: [51.4, -2.72, 51.55, -2.5] },
  { name: "Edinburgh", city: "Edinburgh", region: "Scotland", country: "United Kingdom", bbox: [55.89, -3.33, 56.01, -3.07] },
  { name: "Sheffield", city: "Sheffield", region: "England", country: "United Kingdom", bbox: [53.31, -1.57, 53.47, -1.34] },
  { name: "Nottingham", city: "Nottingham", region: "England", country: "United Kingdom", bbox: [52.89, -1.25, 53.02, -1.06] },
];

/** Can free-text trade list. Every entry resolves through lib/osm/tags.ts. */
export const CRAWL_TRADES = [
  "Restaurants",
  "Cafés",
  "Bakeries",
  "Fast food",
  "Bars",
  "Hotels",
  "Guest houses",
  "Dentists",
  "Clinics",
  "Pharmacies",
  "Hospitals",
  "Law firms",
  "Accountants",
  "Estate agents",
  "Plumbers",
  "Electricians",
  "Carpenters",
  "Auto repair shops",
  "Car dealers",
  "Gyms",
  "Schools",
  "Kindergartens",
  "Beauty salons",
  "Hairdressers",
  "Tailors",
  "Supermarkets",
  "Travel agencies",
  "Printers",
  "Couriers",
  "Architects",
];

export function findPlace(name: string | null | undefined): CrawlPlace | null {
  if (!name) return null;
  const needle = name.trim().toLowerCase();
  if (!needle) return null;
  return (
    CRAWL_PLACES.find(
      (place) =>
        place.name.toLowerCase() === needle ||
        place.city.toLowerCase() === needle ||
        needle.includes(place.name.toLowerCase()),
    ) ?? null
  );
}

export function findTrade(name: string | null | undefined): string | null {
  if (!name) return null;
  const needle = name.trim().toLowerCase();
  if (!needle) return null;
  return (
    CRAWL_TRADES.find(
      (trade) => trade.toLowerCase() === needle || trade.toLowerCase().includes(needle),
    ) ?? null
  );
}
