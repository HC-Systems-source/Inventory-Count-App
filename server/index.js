import { readFileSync } from 'node:fs';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import { pool } from './db.js';
import { createZohoClient } from './zoho-client.mjs';
import { warehouseHasBins, zoneForBin } from './bin-zones.mjs';

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE;
// Rollback switch for the mobile-load pool split (2026-12-16): set this Railway variable to '0' to
// make every client load the full catalog again, same as before — no redeploy needed, since the
// client already just asks for ?pool=with_stock and otherwise doesn't care whether it got a filtered
// or full response. A safety valve in case something about the split goes wrong live in the field.
const STOCK_POOL_ENABLED = process.env.STOCK_POOL_ENABLED !== '0';
const FIELDS = ['item_name', 'sku', 'item_ref', 'warehouse', 'bin_location', 'category', 'physical_stock', 'active', 'source', 'notes', 'created_by', 'box_photo', 'item_photo', 'stock_pool'];
// physical_stock is excluded here — it's never written by a client, only computed server-side by
// the bin_counts_sync_physical_stock trigger (see schema.sql), so a stale client copy can never
// clobber it.
const WRITE_FIELDS = FIELDS.filter((f) => f !== 'physical_stock');
const BC_FIELDS = ['item_id', 'bin_location', 'counter_count', 'verifier_count', 'counter_name', 'verifier_name', 'commitment_type', 'commitment_qty', 'commitment_ref', 'commitment_notes', 'submitted'];

const app = express();
app.use(cors()); // allow all origins; the access code is the real gate
// The item catalog can run into the tens of thousands of rows (~16MB uncompressed as JSON) — gzip
// shrinks that by roughly 85-90% over the wire, which matters a lot more than the trivial CPU cost
// here given how many devices may be polling/pulling at once.
app.use(compression());
// Raised from 5mb now that a synced item can carry two resized reference photos as data: URLs.
app.use(express.json({ limit: '15mb' }));

app.get('/health', (req, res) => res.json({ ok: true }));

app.use('/api', (req, res, next) => {
  const auth = req.get('authorization') || '';
  const code = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!ACCESS_CODE || code !== ACCESS_CODE) return res.status(401).json({ error: 'Wrong or missing access code.' });
  next();
});

// Two independent counters (see schema.sql) so a device only has to reload whichever of the two
// tables actually changed, instead of always refetching the whole item catalog too.
app.get('/api/version', async (req, res, next) => {
  try {
    const { rows } = await pool.query('select items_version, bin_counts_version from sync_state where id = 1');
    res.json({ items_version: rows[0]?.items_version ?? 0, bin_counts_version: rows[0]?.bin_counts_version ?? 0 });
  } catch (ex) { next(ex); }
});

// The phone app passes ?include_photos=0 — reference photos are the one field that can grow large
// per item, and the phone pulls the entire catalog (tens of thousands of rows) on every cold load;
// leaving them out at the source actually saves the download, not just something done with it after.
// Safe to omit for any client: pushChanges() only ever sends a field that differs from what that
// device itself last pulled, so a device that never pulled photos also never pushes them back as
// null and overwrites a real one set elsewhere.
// The phone app also passes ?pool=with_stock — its initial catalog load is scoped to the ~8% of
// items known to actually have stock (see stock_pool in schema.sql), instead of the whole ~49k-row
// catalog. An item outside that set is still fully in this same table — "Request Item" (below) is
// how the phone reaches one of those on demand, by SKU/ItemRef, without downloading the rest of them.
app.get('/api/items', async (req, res, next) => {
  try {
    const includePhotos = req.query.include_photos !== '0';
    // Omitting the photos still leaves a client with no way to tell "no photo" apart from "has one,
    // just didn't download it" — these two cheap booleans are what let the phone show "this item
    // already has a photo" without the bytes themselves.
    const fields = includePhotos ? FIELDS : FIELDS.filter((f) => f !== 'box_photo' && f !== 'item_photo');
    const extra = includePhotos ? '' : ', (box_photo is not null) as has_box_photo, (item_photo is not null) as has_item_photo';
    const where = (STOCK_POOL_ENABLED && req.query.pool === 'with_stock') ? `where stock_pool = 'with_stock'` : '';
    const { rows } = await pool.query(`select id, ${fields.join(', ')}${extra}, created_at, updated_at from items ${where} order by id`);
    res.json(rows);
  } catch (ex) { next(ex); }
});

// Phone-only: looks up one item anywhere in the full catalog by exact SKU or ItemRef (case-
// insensitive) — for when a counter has physically found something that isn't in their loaded
// 'with_stock' set. Promotes it to 'with_stock' so it syncs down like any other catalog change
// (the normal items_version bump already covers notifying every other connected device too), and
// hands back the one row directly so the requesting phone can show it immediately rather than
// waiting for its own next poll. Falls back to a broader Item Name/SKU/ItemRef search against the
// whole catalog when nothing matches exactly — a counter who only knows the item by name, not its
// exact SKU, would otherwise have no way to find it at all (the phone's local, partial-match Item
// Search only ever covers the small loaded 'with_stock' set).
app.post('/api/request-item', async (req, res, next) => {
  try {
    const q = String(req.body?.query || '').trim();
    if (!q) return res.status(400).json({ error: 'A SKU or ItemRef is required.' });
    const { rows } = await pool.query(
      `select id from items where lower(sku) = lower($1) or (item_ref <> '' and lower(item_ref) = lower($1)) limit 1`,
      [q],
    );
    if (!rows.length) {
      const { rows: matches } = await pool.query(
        `select id, item_name, sku, item_ref from items
         where item_name ilike $1 or sku ilike $1 or (item_ref <> '' and item_ref ilike $1)
         order by item_name limit 20`,
        [`%${q}%`],
      );
      return res.json({ found: false, matches });
    }
    const id = rows[0].id;
    await pool.query(`update items set stock_pool = 'with_stock' where id = $1 and stock_pool <> 'with_stock'`, [id]);
    const fields = FIELDS.filter((f) => f !== 'box_photo' && f !== 'item_photo');
    const { rows: itemRows } = await pool.query(
      `select id, ${fields.join(', ')}, (box_photo is not null) as has_box_photo, (item_photo is not null) as has_item_photo, created_at, updated_at
       from items where id = $1`,
      [id],
    );
    // A 'no_stock' item can still have bin_counts already (e.g. counted from the web app, which has
    // no pool restriction, before this one ever got promoted) — bundled here so the requesting phone
    // has them locally right away instead of waiting on its own bin_counts_version to happen to
    // change next (promoting an item doesn't itself touch bin_counts, so that poll might not notice).
    const { rows: binRows } = await pool.query(
      `select id, ${BC_FIELDS.join(', ')}, created_at, updated_at from bin_counts where item_id = $1 order by id`,
      [id],
    );
    res.json({ found: true, item: itemRows[0], bins: binRows });
  } catch (ex) { next(ex); }
});

// Must stay in lockstep with /api/items' own pool filter: the phone's local bin_counts.item_id has a
// foreign key against its local items table, which only has the 'with_stock' rows in it when scoped
// — a bin_counts row for anything else would fail that constraint the instant the phone tried to
// load it, rather than just being a row it happens not to need yet.
app.get('/api/bin_counts', async (req, res, next) => {
  try {
    const where = (STOCK_POOL_ENABLED && req.query.pool === 'with_stock')
      ? `where item_id in (select id from items where stock_pool = 'with_stock')` : '';
    const { rows } = await pool.query(`select id, ${BC_FIELDS.join(', ')}, created_at, updated_at from bin_counts ${where} order by id`);
    res.json(rows);
  } catch (ex) { next(ex); }
});

app.post('/api/sync', async (req, res, next) => {
  const {
    deletes = [], updates = [], inserts = [],
    bcDeletes = [], bcUpdates = [], bcInserts = [],
  } = req.body || {};
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (deletes.length) await client.query('delete from items where id = any($1::bigint[])', [deletes]);
    // An update only carries whichever fields the client actually changed (see pushChanges() in
    // ItemChecker.html) — never assume every WRITE_FIELDS/BC_FIELDS entry is present. Writing the
    // full row unconditionally here would silently resurrect this exact bug server-side even with a
    // client that already sends partial updates.
    for (const u of updates) {
      const fields = WRITE_FIELDS.filter((f) => f in u);
      if (!fields.length) continue;
      // A corrected SKU invalidates any cached Zoho check (see zoho_check_status) — clear it so
      // create-opening-stock treats it as unchecked and looks it up fresh next time, instead of
      // reusing a result that was for a different SKU entirely.
      const extraSet = fields.includes('sku') ? `, zoho_check_status = null, zoho_check_name = '', zoho_checked_at = null` : '';
      await client.query(
        `update items set ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')}${extraSet} where id = $1`,
        [u.id, ...fields.map((f) => u[f])],
      );
    }
    for (const r of inserts) {
      await client.query(
        `insert into items (${WRITE_FIELDS.join(', ')}) values (${WRITE_FIELDS.map((_, i) => `$${i + 1}`).join(', ')})`,
        WRITE_FIELDS.map((f) => r[f]),
      );
    }

    if (bcDeletes.length) await client.query('delete from bin_counts where id = any($1::bigint[])', [bcDeletes]);
    for (const u of bcUpdates) {
      const fields = BC_FIELDS.filter((f) => f in u);
      if (!fields.length) continue;
      await client.query(
        `update bin_counts set ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')} where id = $1`,
        [u.id, ...fields.map((f) => u[f])],
      );
    }
    for (const r of bcInserts) {
      await client.query(
        `insert into bin_counts (${BC_FIELDS.join(', ')}) values (${BC_FIELDS.map((_, i) => `$${i + 1}`).join(', ')})`,
        BC_FIELDS.map((f) => r[f]),
      );
    }

    await client.query('commit');
    res.json({ ok: true });
  } catch (ex) {
    await client.query('rollback');
    const msg = /items_sku_nocase/.test(ex.message) ? 'That SKU already exists.' : ex.message;
    res.status(400).json({ error: msg });
  } finally {
    client.release();
  }
});

// Pushes Opening Stock to Zoho for every item with at least one submitted bin count, EXCEPT:
// manually-added items (source = 'manual' — not from the official Zoho/CSV catalog, so there's
// nothing in Zoho to match by SKU) and any item with a submitted bin where Counter and Verifier
// disagree (the whole item is held out, not just that one bin — a silent partial push would be
// more confusing than an explicit flag). commit=false (the default) does every Zoho lookup but
// skips the actual openingstock write, so the web app can show an accurate preview before the
// user commits to a real, live write to Zoho.
app.post('/api/create-opening-stock', async (req, res, next) => {
  const commit = req.body?.commit === true;
  try {
    const { rows } = await pool.query(`
      select i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source,
             i.zoho_check_status, i.zoho_check_name,
             json_agg(json_build_object('bin_location', bc.bin_location, 'counter_count', bc.counter_count, 'verifier_count', bc.verifier_count)) as bins
      from items i
      join bin_counts bc on bc.item_id = i.id and bc.submitted = 1
      group by i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source,
               i.zoho_check_status, i.zoho_check_name
      order by i.item_name
    `);

    const result = { synced: [], mismatched: [], manual: [], skipped: [], failed: [] };
    const zoho = createZohoClient();
    const needsCheck = [];

    for (const item of rows) {
      const tag = { sku: item.sku, item_name: item.item_name };
      if (item.source === 'manual') {
        const manualTag = { ...tag, id: item.id };
        // Never pushed automatically — a manually-typed SKU/name was read off a box by whoever found
        // it, not confirmed against Zoho, so it needs a human to actually reconcile it there first.
        // Checked against Zoho once and cached (zoho_check_status) rather than on every preview load
        // — with many manual items, re-checking all of them live on every open would both be slow and
        // risk Zoho's own API rate limit for no benefit, since the answer for an unchanged SKU never
        // changes. /api/sync clears the cache when a manual item's sku is actually edited.
        if (item.zoho_check_status) {
          result.manual.push({
            ...manualTag,
            zohoFound: item.zoho_check_status !== 'not_found' && item.zoho_check_status !== 'error',
            zohoName: item.zoho_check_name || null,
            checkError: item.zoho_check_status === 'error' ? 'Last check failed — tap Recheck.' : undefined,
            cached: true,
          });
        } else {
          needsCheck.push({ id: item.id, tag: manualTag });
        }
        continue;
      }

      const hasMismatch = item.bins.some(
        (b) => b.counter_count == null || b.verifier_count == null || b.counter_count !== b.verifier_count);
      if (hasMismatch) { result.mismatched.push({ ...tag, bins: item.bins }); continue; }

      try {
        const zItem = await zoho.findItemBySku(item.sku);
        if (!zItem) { result.skipped.push({ ...tag, reason: 'SKU not found in Zoho.' }); continue; }

        const locationId = await zoho.resolveLocationId(item.warehouse);
        if (!locationId) { result.skipped.push({ ...tag, reason: `Warehouse "${item.warehouse}" not found in Zoho.` }); continue; }

        const hasBins = warehouseHasBins(item.warehouse);
        const storages = [];
        const newBins = [];
        if (hasBins) {
          for (const b of item.bins) {
            const zoneName = zoneForBin(item.warehouse, item.category, b.bin_location);
            const r = await zoho.resolveOrCreateStorage(locationId, zoneName, b.bin_location, commit);
            if (r.storageId) storages.push({ storage_id: r.storageId, in_quantity: String(b.verifier_count) });
            if (r.created) newBins.push({ bin: b.bin_location, zone: r.zoneName });
            // r.noZone (no matching zone at all in Zoho) silently drops this one bin's quantity, same
            // as before — genuinely unresolvable, since there's nowhere to even create it.
          }
          // Only truly dead when nothing resolved AND nothing could even be created (newBins stays
          // empty only when every bin's zone itself doesn't exist in Zoho — see resolveOrCreateStorage).
          if (!storages.length && !newBins.length) { result.skipped.push({ ...tag, reason: 'No resolvable bins in Zoho.' }); continue; }
        }

        // Same placeholder-rate workaround as zoho-sync.mjs (TEMPORARY, see there) — Zoho rejects
        // the write outright when the item has no Purchase Price on file.
        const zohoRate = Number(zItem.purchase_rate) || 0;
        const rate = zohoRate > 0 ? zohoRate : 1;

        if (commit) await zoho.pushOpeningStock(zItem.item_id, { locationId, initialStock: item.physical_stock, rate, storages });
        result.synced.push({ ...tag, qty: item.physical_stock, placeholderRate: zohoRate <= 0, newBins });
      } catch (ex) {
        result.failed.push({ ...tag, error: ex.message });
      }
    }

    // First-time (never-cached) manual items still need a live Zoho lookup — done in small chunks
    // rather than one at a time (slow) or all at once (bursts every pending lookup at Zoho's API in
    // the same instant, risking its rate limit for no real benefit once this list is short-lived).
    const CHUNK = 5;
    for (let i = 0; i < needsCheck.length; i += CHUNK) {
      const chunk = needsCheck.slice(i, i + CHUNK);
      const checked = await Promise.all(chunk.map(async ({ id, tag }) => {
        let status, zohoName = null, zohoFound = null, checkError;
        try {
          const zItem = await zoho.findItemBySku(tag.sku);
          zohoFound = !!zItem;
          zohoName = zItem ? zItem.item_name : null;
          status = zItem
            ? (zItem.item_name.trim().toLowerCase() === tag.item_name.trim().toLowerCase() ? 'found_match' : 'found_mismatch')
            : 'not_found';
        } catch (ex) {
          status = 'error';
          checkError = ex.message;
        }
        try {
          await pool.query(
            `update items set zoho_check_status = $2, zoho_check_name = $3, zoho_checked_at = now() where id = $1`,
            [id, status, zohoName || ''],
          );
        } catch { /* cache write failure shouldn't block showing the result this time around */ }
        return { ...tag, zohoFound, zohoName, checkError, cached: false };
      }));
      result.manual.push(...checked);
    }
    result.manual.sort((a, b) => a.item_name.localeCompare(b.item_name));

    res.json({ ...result, committed: commit });
  } catch (ex) { next(ex); }
});

// Lets a reviewer force a fresh Zoho lookup for one manual item (e.g. after fixing its SKU/name in
// Zoho itself) without waiting for a sku edit to clear the cache. Just clears the cached columns —
// the next /api/create-opening-stock preview load does the actual lookup and re-caches the result.
app.post('/api/recheck-manual-item', async (req, res, next) => {
  try {
    const id = req.body?.id;
    if (!id) return res.status(400).json({ error: 'id is required.' });
    await pool.query(
      `update items set zoho_check_status = null, zoho_check_name = '', zoho_checked_at = null where id = $1`,
      [id],
    );
    res.json({ ok: true });
  } catch (ex) { next(ex); }
});

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Server error.' }); });

async function migrate() {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

migrate()
  .then(() => app.listen(PORT, () => console.log(`Listening on ${PORT}`)))
  .catch((ex) => { console.error('Migration failed:', ex); process.exit(1); });
