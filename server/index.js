import { readFileSync } from 'node:fs';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import { pool } from './db.js';
import { createZohoClient } from './zoho-client.mjs';
import { zoneForCategory } from './bin-zones.mjs';

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE;
const FIELDS = ['item_name', 'sku', 'item_ref', 'warehouse', 'bin_location', 'category', 'physical_stock', 'active', 'source', 'notes', 'created_by', 'box_photo', 'item_photo'];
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

app.get('/api/items', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`select id, ${FIELDS.join(', ')}, created_at, updated_at from items order by id`);
    res.json(rows);
  } catch (ex) { next(ex); }
});

app.get('/api/bin_counts', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`select id, ${BC_FIELDS.join(', ')}, created_at, updated_at from bin_counts order by id`);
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
      await client.query(
        `update items set ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')} where id = $1`,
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
             json_agg(json_build_object('bin_location', bc.bin_location, 'counter_count', bc.counter_count, 'verifier_count', bc.verifier_count)) as bins
      from items i
      join bin_counts bc on bc.item_id = i.id and bc.submitted = 1
      group by i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source
      order by i.item_name
    `);

    const result = { synced: [], mismatched: [], manual: [], skipped: [], failed: [] };
    const zoho = createZohoClient();

    for (const item of rows) {
      const tag = { sku: item.sku, item_name: item.item_name };
      if (item.source === 'manual') { result.manual.push(tag); continue; }

      const hasMismatch = item.bins.some(
        (b) => b.counter_count == null || b.verifier_count == null || b.counter_count !== b.verifier_count);
      if (hasMismatch) { result.mismatched.push({ ...tag, bins: item.bins }); continue; }

      try {
        const zItem = await zoho.findItemBySku(item.sku);
        if (!zItem) { result.skipped.push({ ...tag, reason: 'SKU not found in Zoho.' }); continue; }

        const locationId = await zoho.resolveLocationId(item.warehouse);
        if (!locationId) { result.skipped.push({ ...tag, reason: `Warehouse "${item.warehouse}" not found in Zoho.` }); continue; }

        const storages = [];
        const newBins = [];
        for (const b of item.bins) {
          const zoneName = zoneForCategory(item.category);
          const r = await zoho.resolveOrCreateStorage(locationId, zoneName, b.bin_location, commit);
          if (r.storageId) storages.push({ storage_id: r.storageId, in_quantity: String(b.verifier_count) });
          if (r.created) newBins.push({ bin: b.bin_location, zone: r.zoneName });
          // r.noZone (no matching zone at all in Zoho) silently drops this one bin's quantity, same
          // as before — genuinely unresolvable, since there's nowhere to even create it.
        }
        // Only truly dead when nothing resolved AND nothing could even be created (newBins stays
        // empty only when every bin's zone itself doesn't exist in Zoho — see resolveOrCreateStorage).
        if (!storages.length && !newBins.length) { result.skipped.push({ ...tag, reason: 'No resolvable bins in Zoho.' }); continue; }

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

    res.json({ ...result, committed: commit });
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
