// Mirrors ItemChecker.html's CATEGORY_TO_ZONE map. Kept as a separate small file (not generated
// from the client) because this is the one place server-side code needs it: deciding which Zoho
// zone a bin typed in during counting — but not yet known to Zoho — should be created under when
// pushing Opening Stock.
//
// Confirmed against the real Zoho org:
// - HC WH3 BAESA zones (2026-12-15): Chandelier, Pendant Light, Wall Light, Table Lamp, Floor Lamp,
//   Ceiling Light, Default Zone, Receiving Zone, Package Zone.
// - HC WH1 BANAWE zones (2026-12-19): Default Zone, Receiving Zone, Package Zone, Showroom Display
//   (bin: Showroom1), Damage Zone (bin: Damage Zone), Room 503 (RW1RK1SF1..RW5RK9SF4).
// - HC WH2 SPEAKER (2026-12-19): no zones / no bin tracking in Zoho — Opening Stock is pushed at
//   the warehouse level (omitting `storages` from the Zoho API payload).
export const NO_BIN_WAREHOUSES = new Set(['HC WH2 SPEAKER']);
export function warehouseHasBins(warehouse) {
  return !NO_BIN_WAREHOUSES.has(String(warehouse || '').trim().toUpperCase());
}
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
  'Mirrors': 'MIrrors',
};
export const DEFAULT_ZONE = 'Default Zone';

// A category with no known zone (or no category set at all) falls back to Zoho's own default
// zone — the one real catch-all that's guaranteed to exist, rather than guessing at one.
export function zoneForCategory(category) {
  return CATEGORY_TO_ZONE[String(category || '').trim()] || DEFAULT_ZONE;
}

// Warehouse-aware zone lookup for auto-creating a missing bin in Zoho.
// HC WH1 BANAWE doesn't have product-category zones in Zoho — routing a Banawe bin to e.g.
// "Chandelier" would fail with noZone and silently drop its quantity.
export function zoneForBin(warehouse, category, binName) {
  const wh = String(warehouse || '').trim();
  const bin = String(binName || '').trim();
  if (/^receiving/i.test(bin)) return 'Receiving Zone';
  if (/^package/i.test(bin)) return 'Package Zone';
  if (/^default area$/i.test(bin)) return DEFAULT_ZONE;
  if (wh === 'HC WH1 BANAWE') {
    if (/^RW\d+RK\d+SF\d+$/i.test(bin)) return 'Room 503';
    if (/^showroom/i.test(bin)) return 'Showroom Display';
    if (/^damage/i.test(bin)) return 'Damage Zone';
    return DEFAULT_ZONE;
  }
  if (wh === 'HC WH3 BAESA') {
    if (/^default1$/i.test(bin)) return 'Damage Zone';
    if (/^mirrors/i.test(bin)) return 'MIrrors';
    if (/^replacement/i.test(bin)) return 'Replacement Zone';
    if (/^FR-ALE/i.test(bin)) return 'Furniture Republic';
  }
  return zoneForCategory(category);
}
