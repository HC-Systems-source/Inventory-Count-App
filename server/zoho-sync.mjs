// Pushes submitted bin counts into Zoho Inventory's Opening Stock, one item at a time.
// Dry-run by default — prints the exact payload for every item without writing anything.
// Pass --commit to actually call Zoho. Pass --sku=<SKU> to limit to one item while testing.
//
// Usage:
//   node zoho-sync.mjs                   # dry run, all items with submitted bin counts
//   node zoho-sync.mjs --sku=HC-ABC-123  # dry run, one item
//   node zoho-sync.mjs --sku=HC-ABC-123 --commit   # actually write that one item to Zoho
import { readFileSync } from 'node:fs';
import { createZohoClient } from './zoho-client.mjs';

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

const APP_API_BASE_URL = process.env.APP_API_BASE_URL || 'http://localhost:54330';
const APP_ACCESS_CODE = process.env.APP_ACCESS_CODE || 'test-code-123';

const COMMIT = process.argv.includes('--commit');
const ONLY_SKU = (process.argv.find((a) => a.startsWith('--sku=')) || '').slice(6) || null;

async function appApi(path) {
  const res = await fetch(`${APP_API_BASE_URL}${path}`, { headers: { Authorization: `Bearer ${APP_ACCESS_CODE}` } });
  if (!res.ok) throw new Error(`App API error on ${path}: ${res.status}`);
  return res.json();
}

async function main() {
  const zoho = createZohoClient();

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

  // Tallied across the whole batch so a real run ends with one clear summary instead of just a wall
  // of per-item logs — important once this runs unattended over thousands of items.
  const summary = { synced: 0, skipped: 0, failed: 0 };

  for (const { item, bins } of byItem.values()) {
    console.log(`\n=== ${item.item_name} (${item.sku}) ===`);
    try {
      const zItem = await zoho.findItemBySku(item.sku);
      if (!zItem) { console.log('  SKIP — SKU not found in Zoho.'); summary.skipped++; continue; }

      const locationId = await zoho.resolveLocationId(item.warehouse);
      if (!locationId) { console.log(`  SKIP — warehouse "${item.warehouse}" not found in Zoho locations.`); summary.skipped++; continue; }

      const storages = [];
      for (const b of bins) {
        const storageId = await zoho.resolveStorageId(locationId, b.bin_location);
        if (!storageId) { console.log(`  SKIP bin "${b.bin_location}" — not found under this warehouse in Zoho.`); continue; }
        storages.push({ storage_id: storageId, in_quantity: String(b.verifier_count) });
      }
      if (!storages.length) { console.log('  SKIP — no resolvable bins.'); summary.skipped++; continue; }

      // Use the item's own Purchase Price, already set in Zoho when it was created (we don't track
      // cost locally). Zoho REJECTS the write outright (HTTP 400, code 2051, "Please enter a
      // positive opening stock rate") when this is 0 — confirmed by testing directly, contradicting
      // this comment's earlier assumption that it would be silently accepted.
      // TEMPORARY (2026-12-14): rather than skip items with no Purchase Price on file in Zoho, push
      // them with a placeholder rate of 1.00 so opening stock still lands for testing. Revisit once
      // real Purchase Prices are set in Zoho for these items — the placeholder is not a real cost.
      const zohoRate = Number(zItem.purchase_rate) || 0;
      const rate = zohoRate > 0 ? zohoRate : 1;
      if (zohoRate <= 0) console.log('  No Purchase Price set on this item in Zoho — using placeholder rate 1.00.');
      console.log(`  Zoho item_id: ${zItem.item_id}`);
      console.log(`  PUT /variants/${zItem.item_id}/openingstock`);

      if (COMMIT) {
        const { body, result } = await zoho.pushOpeningStock(zItem.item_id, { locationId, initialStock: item.physical_stock, rate, storages });
        console.log('  Body:', JSON.stringify(body, null, 2));
        console.log('  ->', result.message);
        summary.synced++;
      } else {
        console.log('  Body:', JSON.stringify({ locations: [{ location_id: locationId, initial_stock: String(item.physical_stock), initial_stock_rate: String(rate), storages }] }, null, 2));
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
