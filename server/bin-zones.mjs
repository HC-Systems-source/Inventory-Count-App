// Mirrors ItemChecker.html's CATEGORY_TO_ZONE map. Kept as a separate small file (not generated
// from the client) because this is the one place server-side code needs it: deciding which Zoho
// zone a bin typed in during counting — but not yet known to Zoho — should be created under when
// pushing Opening Stock. Confirmed against the real Zoho org (2026-12-15): its zone names match
// these exactly (Chandelier, Pendant Light, Wall Light, Table Lamp, Floor Lamp, Ceiling Light,
// Default Zone, Receiving Zone, Package Zone).
export const CATEGORY_TO_ZONE = {
  Chandeliers: 'Chandelier',
  'Cluster Chandeliers': 'Chandelier',
  'Ceiling Lights': 'Ceiling Light',
  'Semi Flush Mounted Lights': 'Ceiling Light',
  'Wall Lights': 'Wall Light',
  'Outdoor Wall Lights': 'Wall Light',
  'Pendant Lights': 'Pendant Light',
  'Outdoor Pendant Lights': 'Pendant Light',
  'Floor Lamps': 'Floor Lamp',
  'Outdoor Floor Lamps': 'Floor Lamp',
  'Table Lamps': 'Table Lamp',
  'Outdoor Table Lamps': 'Table Lamp',
  'Rechargeable Table Lamps': 'Table Lamp',
};
export const DEFAULT_ZONE = 'Default Zone';

// A category with no known zone (or no category set at all) falls back to Zoho's own default
// zone — the one real catch-all that's guaranteed to exist, rather than guessing at one.
export function zoneForCategory(category) {
  return CATEGORY_TO_ZONE[String(category || '').trim()] || DEFAULT_ZONE;
}
