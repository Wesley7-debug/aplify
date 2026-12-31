/** Overture basic categories mapped to Aplify trade keys. */
export const TRADE_BY_CATEGORY: Record<string, string> = {
  restaurant: "restaurant",
  casual_eatery: "restaurant",
  fast_food_restaurant: "fast-food",
  bar: "bar",
  lounge: "bar",
  hotel: "hotel",
  lodging: "hotel",
  fashion_and_apparel_store: "clothes",
  electronics_store: "electronics",
  pharmacy_and_drug_store: "pharmacy",
  hospital: "hospital",
  health_care: "clinic",
  personal_or_beauty_service: "beauty",
  personal_care_and_beauty_store: "beauty",
  wellness_service: "spa",
  real_estate_service: "estate-agent",
  professional_service: "company",
  corporate_or_business_office: "company",
  shopping: "convenience",
  shopping_mall: "mall",
  food_and_beverage_store: "supermarket",
  hardware_home_and_garden_store: "hardware",
  home_service: "company",
  media_service: "company",
  building_or_construction_service: "builder",
  automotive_service: "car-repair",
  auto_dealer: "car",
  printing_service: "printing",
  technical_service: "company",
  financial_service: "financial",
  bank_or_credit_union: "bank",
  travel_service: "travel-agency",
  design_service: "company",
  b2b_transportation_and_storage_service: "logistics",
  b2b_service: "company",
  b2b_office_and_professional_service: "company",
  laundry_service: "laundry",
  manufacturer: "company",
  supplier_or_distributor: "company",
  farm: "farm",
  event_or_party_service: "restaurant",
  books_music_and_video_store: "books",
  arts_crafts_and_hobby_store: "art",
  agricultural_service: "farm",
};

export const NON_COMMERCIAL_CATEGORIES = [
  "religious_organization",
  "christian_place_of_worship",
  "place_of_worship",
  "place_of_learning",
  "education",
  "college_university",
  "high_school",
  "elementary_school",
  "specialty_school",
  "educational_service",
  "government_office",
  "civic_organization",
  "social_or_community_service",
  "historic_site",
  "arts_and_entertainment",
  "public_and_government",
];

const TRADE_CATEGORIES = new Map<string, string[]>();
for (const [category, trade] of Object.entries(TRADE_BY_CATEGORY)) {
  const list = TRADE_CATEGORIES.get(trade) ?? [];
  list.push(category);
  TRADE_CATEGORIES.set(trade, list);
}

export function categoriesForTrade(tradeKey: string): string[] {
  return TRADE_CATEGORIES.get(tradeKey) ?? [];
}
