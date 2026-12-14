// Pushes submitted bin counts into Zoho Inventory's Opening Stock, one item at a time.
// Dry-run by default — prints the exact payload for every item without writing anything.
// Pass --commit to actually call Zoho. Pass --sku=<SKU> to limit to one item while testing.
//
// Usage:
//   node zoho-sync.mjs                   # dry run, all items with submitted bin counts
//   node zoho-sync.mjs --sku=HC-ABC-123  # dry run, one item
//   node zoho-sync.mjs --sku=HC-ABC-123 --commit   # actually write that one item to Zoho
import { readFileSync } from 'node:fs';

function loadEnv() {
  try {
    const text = readFileSync(new URL('./.env', import.meta.url), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    }
  } catch { /* no .env file — rely on real environment variables (e.g. on Railway) */ }
}
loadEnv();

const {
  ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_ORG_ID,
  ZOHO_API_DOMAIN = 'https://www.zohoapis.com', ZOHO_ACCOUNTS_DOMAIN = 'https://accounts.zoho.com',
} = process.env;
const APP_API_BASE_URL = process.env.APP_API_BASE_URL || 'http://localhost:54330';
const APP_ACCESS_CODE = process.env.APP_ACCESS_CODE || 'test-code-123';

const COMMIT = process.argv.includes('--commit');
const ONLY_SKU = (process.argv.find((a) => a.startsWith('--sku=')) || '').slice(6) || null;

async function getAccessToken() {
  const res = await fetch(`${ZOHO_ACCOUNTS_DOMAIN}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: ZOHO_REFRESH_TOKEN, client_id: ZOHO_CLIENT_ID,
      client_secret: ZOHO_CLIENT_SECRET, grant_type: 'refresh_token',
    }),
  });
  const json = await res.json();
  if (!json.access_token) throw new Error(`Zoho auth failed: ${JSON.stringify(json)}`);
  return json.access_token;
}

async function zoho(token, path, opts = {}) {
  const url = `${ZOHO_API_DOMAIN}${path}${path.includes('?') ? '&' : '?'}organization_id=${ZOHO_ORG_ID}`;
  const res = await fetch(url, {
    ...opts,
    headers: { Authorization: `Zoho-oauthtoken ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`Zoho API error on ${path}: ${JSON.stringify(json)}`);
  return json;
}

async function appApi(path) {
  const res = await fetch(`${APP_API_BASE_URL}${path}`, { headers: { Authorization: `Bearer ${APP_ACCESS_CODE}` } });
  if (!res.ok) throw new Error(`App API error on ${path}: ${res.status}`);
  return res.json();
}

async function main() {
  const token = await getAccessToken();

  const items = await appApi('/api/items');
  const binCounts = await appApi('/api/bin_counts');
  const itemById = Object.fromEntries(items.map((i) => [i.id, i]));
  const submitted = binCounts.filter((b) => b.submitted === 1);

  const byItem = new Map();
  for (const b of submitted) {
    const item = itemById[b.item_id];
    if (!item) continue;
    if (ONLY_SKU && item.sku !== ONLY_SKU) continue;
    if (!byItem.has(item.id)) byItem.set(item.id, { item, bins: [] });
    byItem.get(item.id).bins.push(b);
  }
  if (byItem.size === 0) { console.log('Nothing to sync (no submitted bin counts match).'); return; }

  // Caches so a 100-item run doesn't refetch Zoho's warehouse/bin lists over and over.
  const locationCache = new Map(); // warehouse name -> location_id
  const storageCacheByLocation = new Map(); // location_id -> Map(bin name -> storage_id)

  async function resolveLocationId(warehouseName) {
    if (locationCache.size === 0) {
      const { locations } = await zoho(token, '/inventory/v1/locations');
      for (const loc of locations) locationCache.set(loc.location_name, loc.location_id);
    }
    return locationCache.get(warehouseName);
  }

  async function resolveStorageId(locationId, binName) {
    if (!storageCacheByLocation.has(locationId)) {
      // A warehouse can have hundreds of bins (ours has 265+ under HC WH3 BAESA) — the API caps
      // each page at 200, so a single unpaginated call silently misses later zones (e.g. Table Lamp).
      const map = new Map();
      let page = 1, hasMore = true;
      while (hasMore) {
        const { storage_locations, page_context } = await zoho(
          token, `/inventory/v1/storagelocations?location_id=${locationId}&per_page=200&page=${page}`);
        for (const s of storage_locations) map.set(s.name, s.storage_id);
        hasMore = page_context.has_more_page;
        page += 1;
      }
      storageCacheByLocation.set(locationId, map);
    }
    return storageCacheByLocation.get(locationId).get(binName);
  }

  // Tallied across the whole batch so a real run ends with one clear summary instead of just a wall
  // of per-item logs — important once this runs unattended over thousands of items.
  const summary = { synced: 0, skipped: 0, failed: 0 };

  for (const { item, bins } of byItem.values()) {
    console.log(`\n=== ${item.item_name} (${item.sku}) ===`);
    try {
      const found = await zoho(token, `/inventory/v1/items?sku=${encodeURIComponent(item.sku)}`);
      const zItem = found.items?.[0];
      if (!zItem) { console.log('  SKIP — SKU not found in Zoho.'); summary.skipped++; continue; }

      const locationId = await resolveLocationId(item.warehouse);
      if (!locationId) { console.log(`  SKIP — warehouse "${item.warehouse}" not found in Zoho locations.`); summary.skipped++; continue; }

      const storages = [];
      for (const b of bins) {
        const storageId = await resolveStorageId(locationId, b.bin_location);
        if (!storageId) { console.log(`  SKIP bin "${b.bin_location}" — not found under this warehouse in Zoho.`); continue; }
        storages.push({ storage_id: storageId, in_quantity: String(b.verifier_count) });
      }
      if (!storages.length) { console.log('  SKIP — no resolvable bins.'); summary.skipped++; continue; }

      // Use the item's own Purchase Price, already set in Zoho when it was created (we don't track
      // cost locally). Zoho REJECTS the write outright (HTTP 400, code 2051, "Please enter a
      // positive opening stock rate") when this is 0 — confirmed by testing directly, contradicting
      // this comment's earlier assumption that it would be silently accepted. Checking for it here
      // up front, instead of only in the catch block below, means the log says plainly *why* — not
      // just a raw Zoho error string — for what will likely be the most common skip reason in a real
      // migration run (plenty of items may genuinely have no cost on file yet in Zoho).
      const rate = Number(zItem.purchase_rate) || 0;
      if (rate <= 0) { console.log('  SKIP — no Purchase Price set on this item in Zoho (opening stock rate must be positive).'); summary.skipped++; continue; }
      const body = { locations: [{ location_id: locationId, initial_stock: String(item.physical_stock), initial_stock_rate: String(rate), storages }] };
      console.log(`  Zoho item_id: ${zItem.item_id}`);
      console.log(`  PUT /variants/${zItem.item_id}/openingstock`);
      console.log('  Body:', JSON.stringify(body, null, 2));

      if (COMMIT) {
        const result = await zoho(token, `/inventory/v1/variants/${zItem.item_id}/openingstock`, {
          method: 'PUT', body: JSON.stringify(body),
        });
        console.log('  ->', result.message);
        summary.synced++;
      } else {
        console.log('  (dry run — rerun with --commit to actually push this to Zoho)');
        summary.synced++;
      }
    } catch (ex) {
      // A single item's failure (unexpected Zoho error, network blip, etc.) must never abort the
      // rest of the batch — without this, one bad item partway through a real run would silently
      // leave every item after it unsynced, with nothing in the log to say so.
      console.log(`  FAILED — ${ex.message}`);
      summary.failed++;
    }
  }

  console.log(`\n--- Summary: ${summary.synced} synced, ${summary.skipped} skipped, ${summary.failed} failed (of ${byItem.size} items with submitted counts) ---`);
}

main().catch((ex) => { console.error(ex); process.exit(1); });
