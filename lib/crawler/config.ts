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
  // Africa (outside Nigeria)
  { name: "Cape Town", city: "Cape Town", region: "Western Cape", country: "South Africa", bbox: [-34.1, 18.3, -33.8, 18.7] },
  { name: "Johannesburg", city: "Johannesburg", region: "Gauteng", country: "South Africa", bbox: [-26.35, 27.85, -26.0, 28.25] },
  { name: "Nairobi", city: "Nairobi", region: "Nairobi", country: "Kenya", bbox: [-1.45, 36.65, -1.15, 37.0] },
  { name: "Accra", city: "Accra", region: "Greater Accra", country: "Ghana", bbox: [5.45, -0.35, 5.75, 0.1] },
  { name: "Cairo", city: "Cairo", region: "Cairo", country: "Egypt", bbox: [29.95, 31.15, 30.15, 31.4] },
  // Europe
  { name: "Berlin", city: "Berlin", region: "Berlin", country: "Germany", bbox: [52.35, 13.1, 52.68, 13.75] },
  { name: "Munich", city: "Munich", region: "Bavaria", country: "Germany", bbox: [48.05, 11.35, 48.25, 11.75] },
  { name: "Paris", city: "Paris", region: "Ile-de-France", country: "France", bbox: [48.75, 2.22, 48.95, 2.48] },
  { name: "Lyon", city: "Lyon", region: "Auvergne-Rhone-Alpes", country: "France", bbox: [45.7, 4.75, 45.82, 4.95] },
  { name: "Amsterdam", city: "Amsterdam", region: "North Holland", country: "Netherlands", bbox: [52.3, 4.75, 52.43, 5.02] },
  { name: "Madrid", city: "Madrid", region: "Community of Madrid", country: "Spain", bbox: [40.33, -3.85, 40.55, -3.55] },
  { name: "Barcelona", city: "Barcelona", region: "Catalonia", country: "Spain", bbox: [41.32, 2.05, 41.47, 2.25] },
  { name: "Rome", city: "Rome", region: "Lazio", country: "Italy", bbox: [41.75, 12.35, 42.0, 12.65] },
  { name: "Milan", city: "Milan", region: "Lombardy", country: "Italy", bbox: [45.4, 9.05, 45.55, 9.3] },
  { name: "Lisbon", city: "Lisbon", region: "Lisbon", country: "Portugal", bbox: [38.67, -9.25, 38.8, -9.08] },
  { name: "Dublin", city: "Dublin", region: "Leinster", country: "Ireland", bbox: [53.28, -6.4, 53.42, -6.1] },
  // North America (outside US)
  { name: "Toronto", city: "Toronto", region: "Ontario", country: "Canada", bbox: [43.58, -79.65, 43.85, -79.1] },
  { name: "Vancouver", city: "Vancouver", region: "British Columbia", country: "Canada", bbox: [49.2, -123.25, 49.32, -122.98] },
  { name: "Mexico City", city: "Mexico City", region: "Mexico City", country: "Mexico", bbox: [19.3, -99.3, 19.6, -98.95] },
  // South America
  { name: "Sao Paulo", city: "Sao Paulo", region: "Sao Paulo", country: "Brazil", bbox: [-23.75, -46.85, -23.45, -46.45] },
  { name: "Rio de Janeiro", city: "Rio de Janeiro", region: "Rio de Janeiro", country: "Brazil", bbox: [-23.05, -43.8, -22.75, -43.15] },
  { name: "Buenos Aires", city: "Buenos Aires", region: "Buenos Aires", country: "Argentina", bbox: [-34.72, -58.55, -34.5, -58.35] },
  { name: "Bogota", city: "Bogota", region: "Bogota", country: "Colombia", bbox: [4.5, -74.2, 4.8, -73.95] },
  { name: "Lima", city: "Lima", region: "Lima", country: "Peru", bbox: [-12.2, -77.15, -11.9, -76.9] },
  { name: "Santiago", city: "Santiago", region: "Santiago Metropolitan", country: "Chile", bbox: [-33.65, -70.8, -33.35, -70.5] },
  // Asia & Middle East
  { name: "Mumbai", city: "Mumbai", region: "Maharashtra", country: "India", bbox: [18.88, 72.75, 19.3, 73.05] },
  { name: "New Delhi", city: "New Delhi", region: "Delhi", country: "India", bbox: [28.4, 76.85, 28.85, 77.4] },
  { name: "Bengaluru", city: "Bengaluru", region: "Karnataka", country: "India", bbox: [12.8, 77.4, 13.15, 77.8] },
  { name: "Singapore", city: "Singapore", region: "Singapore", country: "Singapore", bbox: [1.23, 103.62, 1.47, 103.99] },
  { name: "Tokyo", city: "Tokyo", region: "Tokyo", country: "Japan", bbox: [35.5, 139.55, 35.85, 139.95] },
  { name: "Seoul", city: "Seoul", region: "Seoul", country: "South Korea", bbox: [37.42, 126.75, 37.7, 127.2] },
  { name: "Dubai", city: "Dubai", region: "Dubai", country: "United Arab Emirates", bbox: [25.0, 55.05, 25.3, 55.45] },
  // Oceania
  { name: "Sydney", city: "Sydney", region: "New South Wales", country: "Australia", bbox: [-34.0, 150.75, -33.65, 151.3] },
  { name: "Melbourne", city: "Melbourne", region: "Victoria", country: "Australia", bbox: [-38.0, 144.7, -37.6, 145.2] },
  { name: "Auckland", city: "Auckland", region: "Auckland", country: "New Zealand", bbox: [-37.05, 174.6, -36.7, 175.0] },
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
