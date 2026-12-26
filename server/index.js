import { readFileSync } from 'node:fs';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import { pool } from './db.js';
import { createZohoClient } from './zoho-client.mjs';
import { createSubsystemClient } from './subsystem-client.mjs';
import { warehouseHasBins, zoneForBin } from './bin-zones.mjs';
import { computeSessionVariance, packWholeItemBatches } from './variance-engine.mjs';

// Created once at module load, not per request: its access token and its location/bin/zone lookup
// caches (resolveLocationId/resolveStorageId/resolveZoneId in zoho-client.mjs) are worth keeping
// across every /api/create-opening-stock call for the life of the process — a fresh client per
// request forced every single call (even a small merge-phase page) to redo the OAuth token exchange
// and re-paginate every one of HC WH3 BAESA's 265+ bins from scratch, which is what made even a
// small page take minutes instead of seconds once chunked concurrency tried to fill that cache from
// several items at once (zoho-client.mjs's 401 handling covers the token eventually expiring).
const zohoClient = createZohoClient();

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE;
// Rollback switch for the mobile-load pool split (2026-12-16): set this Railway variable to '0' to
// make every client load the full catalog again, same as before — no redeploy needed, since the
// client already just asks for ?pool=with_stock and otherwise doesn't care whether it got a filtered
// or full response. A safety valve in case something about the split goes wrong live in the field.
const STOCK_POOL_ENABLED = process.env.STOCK_POOL_ENABLED !== '0';
// Post-cutover safety lock: set OPENING_STOCK_LOCKED=1 in Railway once Opening Stock cutover is
// complete so nobody can accidentally re-run Opening Stock after Cycle/EOM counts begin.
const OPENING_STOCK_LOCKED = process.env.OPENING_STOCK_LOCKED === '1';
// Matches Inventory-Subsystem's MAX_AUTO_SUBMIT_LINES = 25 so Cycle Count batches auto-submit
// cleanly through the 13-rule guardrail engine without getting deferred to DRAFT.
const MAX_IA_BATCH_LINES = 25;
const VALID_CYCLE_WAREHOUSES = new Set(['HC WH3 BAESA', 'HC WH1 BANAWE', 'HC WH2 SPEAKER']);
// Many "+ Add Item" rows record a one-off customized piece (different box photo, same product
// family) that Zoho never itemizes individually — Zoho only carries one generic SKU per family
// (e.g. "CUSTOMIZED (CHANDELIER)"). Rather than push each duplicate as its own unmatched manual
// item (and have it sit excluded forever), fold its submitted bins into the one real Zoho item
// below at push time — the catalog rows themselves are left untouched for All Items/Counted.
// Keyed by the manual item's id (stable even if its SKU/name text is edited later), not by its SKU
// text, since that text is inconsistent across rows (typos, different casing/punctuation).
// A target is either a local items.id (number — the canonical Zoho item already has a catalog row
// here, e.g. from a past count or import) or a Zoho SKU string (for a brand-new Zoho item that
// hasn't been imported into this catalog yet — findItemBySku looks it up in Zoho directly, same as
// any normal item, so no local catalog row is required).
const CUSTOMIZED_ITEM_MERGE_MAP = new Map([
  // -> CUSTOMIZED (CHANDELIER) [12935]
  [48946, 12935], // PR-1075 CUSTOMIZED CHANDELIER
  [48944, 12935], // chandelier customized
  // -> CUSTOMIZED (CLUSTER CHANDELIER) [12936]
  [48988, 12936], // PR-9818 CUSTOMIZED (CLUSTER CHANDELIER)
  [48958, 12936], // PR-3994 / CUSTOMIZED(CHANDELIER) — confirmed cluster, not regular chandelier
  [48964, 12936], // customized cluster chandelier
  // -> CUSTOMIZED (PENDANT LIGHT) [12937]
  [48976, 12937], // PR-9641 80cm CUSTOMIZED PENDANT LIGHT
  [48977, 12937], // PR-9640 100CM CUSTOMIZED PENDAMT LIGHT
  [48978, 12937], // PR-10542 CUSTOMIZE PENDANT LIGHT
  [48983, 12937], // CUSTOMIZED (PENDANT LIGHT) PR-10156
  [48941, 12937], // pendant light (customized)
  [48919, 12937], // Customized Pendant Lamp
  [48940, 12937], // customized pendant light
  // -> CUSTOMIZED (WALL LAMP) [12940]
  [48954, 12940], // customized wall lamp 01
  [48967, 12940], // customized wall lamp 02
  [48970, 12940], // customized wall lamp (04)
  [48968, 12940], // customized wall lamp 03
  [48939, 12940], // wall light customized
  [48974, 12940], // PR-9372 CUSTOMIZE WALL LAMP
  [48934, 12940], // customized wall lamp
  // -> CUSTOMIZED OUTDOOR LIGHT [24076]
  [48973, 24076], // PR-8955 Customize Outdoor Light
  // -> CUSTOMIZED (CEILING MOUNTED) — new Zoho item (2026-12-24), not yet in local catalog
  [48933, 'CUSTOMIZED (CEILING MOUNTED)'],  // cuztomized (ceiling mounted)
  [48953, 'CUSTOMIZED (CEILING MOUNTED)'],  // customized ceiling light mounted
  [48942, 'CUSTOMIZED (CEILING MOUNTED)'],  // customized ceiling mounted
  // -> CUSTOMIZED (MIRROR) — new Zoho item (2026-12-24), not yet in local catalog
  [48991, 'CUSTOMIZED (MIRROR)'],  // Customized Mirror / PR-9067
]);
// A duplicate of CUSTOMIZED (CHANDELIER) [12935] created with an underscore instead of a space —
// never had any stock or submitted counts, confirmed safe to delete. Removed in the same request
// that commits the BAESA Opening Stock push (instead of a separate manual step) so the catalog
// cleanup and the push that made it finally safe to do both go out together.
const DUPLICATE_ITEM_IDS_TO_DELETE = [24073]; // CUSTOMIZED_(CHANDELIER)
const FIELDS = ['item_name', 'sku', 'item_ref', 'warehouse', 'bin_location', 'category', 'physical_stock', 'active', 'source', 'notes', 'created_by', 'box_photo', 'item_photo', 'stock_pool'];
// physical_stock is excluded here — it's never written by a client, only computed server-side by
// the bin_counts_sync_physical_stock trigger (see schema.sql), so a stale client copy can never
// clobber it.
const WRITE_FIELDS = FIELDS.filter((f) => f !== 'physical_stock');
const BC_FIELDS = ['item_id', 'session_id', 'warehouse', 'bin_location', 'counter_count', 'verifier_count', 'counter_name', 'verifier_name', 'commitment_type', 'commitment_qty', 'commitment_ref', 'commitment_notes', 'submitted'];
// adjustment_export_id is server-only (stamped when a Cycle/EOM count row is exported to
// Inventory-Subsystem) — readable by clients for lock badges, never writable via /api/sync.
const BC_READ_FIELDS = [...BC_FIELDS, 'adjustment_export_id'];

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

// Read-only view of CUSTOMIZED_ITEM_MERGE_MAP, so the Zoho Opening Balance CSV export (client-side,
// in ItemChecker.html) can fold the same manual "+ Add Item" rows into their one real Zoho item the
// live push already does — without a second, hand-kept copy of this mapping drifting out of sync
// with the real one above. Target is either a local item id (number) or a brand-new Zoho SKU text
// with no local catalog row yet (string) — the client tells them apart by typeof, same as here.
app.get('/api/merge-map', (req, res) => {
  res.json({ merge: [...CUSTOMIZED_ITEM_MERGE_MAP.entries()].map(([manualId, target]) => ({ manualId, target })) });
});

// Three independent counters (see schema.sql) so a device only has to reload whichever table
// actually changed, instead of always refetching the whole item catalog too.
app.get('/api/version', async (req, res, next) => {
  try {
    const { rows } = await pool.query('select items_version, bin_counts_version, sessions_version from sync_state where id = 1');
    res.json({
      items_version: rows[0]?.items_version ?? 0,
      bin_counts_version: rows[0]?.bin_counts_version ?? 0,
      sessions_version: rows[0]?.sessions_version ?? 0,
    });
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
    const reqSessionId = req.body?.session_id != null && Number.isFinite(Number(req.body.session_id))
      ? Number(req.body.session_id)
      : null;
    const { rows: binRows } = reqSessionId != null
      ? await pool.query(
          `select id, ${BC_READ_FIELDS.join(', ')}, created_at, updated_at from bin_counts where item_id = $1 and session_id = $2 order by id`,
          [id, reqSessionId],
        )
      : await pool.query(
          `select id, ${BC_READ_FIELDS.join(', ')}, created_at, updated_at from bin_counts where item_id = $1 order by id`,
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
    const clauses = [];
    const params = [];
    if (STOCK_POOL_ENABLED && req.query.pool === 'with_stock') {
      clauses.push(`item_id in (select id from items where stock_pool = 'with_stock')`);
    }
    if (req.query.session_id) {
      params.push(Number(req.query.session_id));
      clauses.push(`session_id = $${params.length}`);
    }
    const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
    const { rows } = await pool.query(`select id, ${BC_READ_FIELDS.join(', ')}, created_at, updated_at from bin_counts ${where} order by id`, params);
    res.json(rows);
  } catch (ex) { next(ex); }
});

// Helper: returns the default opening_stock session id, the currently open Cycle/EOM session
// per warehouse (Option 2: at most one open Cycle/EOM session per warehouse), and any frozen
// Cycle/EOM session per warehouse (so phones pause instead of falling back to Opening Stock).
async function loadActiveSessionMap(dbClient = pool) {
  const { rows } = await dbClient.query(
    `select id, mode, status, warehouse_scope from count_sessions where status in ('open', 'frozen') or mode = 'opening_stock' order by id desc`,
  );
  const opening = rows.find((r) => r.mode === 'opening_stock');
  const activeByWarehouse = {};
  const frozenByWarehouse = {};
  for (const r of rows) {
    if (r.mode === 'opening_stock' || !r.warehouse_scope || r.warehouse_scope === 'ALL') continue;
    if (r.status === 'open' && !activeByWarehouse[r.warehouse_scope]) {
      activeByWarehouse[r.warehouse_scope] = Number(r.id);
    } else if (r.status === 'frozen' && !frozenByWarehouse[r.warehouse_scope]) {
      frozenByWarehouse[r.warehouse_scope] = Number(r.id);
    }
  }
  for (const wh of Object.keys(activeByWarehouse)) delete frozenByWarehouse[wh];
  return {
    openingStockSessionId: opening ? Number(opening.id) : null,
    openingStockLocked: OPENING_STOCK_LOCKED || Boolean(opening && opening.status !== 'open'),
    activeByWarehouse,
    frozenByWarehouse,
  };
}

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
      // Never lose an existing box/item photo when a client (including older APKs) uploads a new one
      // over items.box_photo / items.item_photo — archive the previous photo and append the new one
      // inside item_photos so every upload is preserved.
      const touchingPhoto = fields.includes('box_photo') || fields.includes('item_photo');
      let oldPhotoRow = null;
      if (touchingPhoto) {
        const { rows: prevRows } = await client.query(
          `select box_photo, item_photo, created_by from items where id = $1`,
          [u.id],
        );
        oldPhotoRow = prevRows[0] || null;
      }
      // A corrected SKU invalidates any cached Zoho check (see zoho_check_status) — clear it so
      // create-opening-stock treats it as unchecked and looks it up fresh next time, instead of
      // reusing a result that was for a different SKU entirely.
      const extraSet = fields.includes('sku') ? `, zoho_check_status = null, zoho_check_name = '', zoho_checked_at = null` : '';
      await client.query(
        `update items set ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')}${extraSet} where id = $1`,
        [u.id, ...fields.map((f) => u[f])],
      );
      if (oldPhotoRow) {
        for (const kind of ['box', 'item']) {
          const col = `${kind}_photo`;
          if (!(col in u)) continue;
          const prevUrl = oldPhotoRow[col];
          const nextUrl = u[col];
          if (prevUrl && prevUrl !== nextUrl && typeof prevUrl === 'string' && prevUrl.startsWith('data:image/')) {
            const { rows: hasPrev } = await client.query(
              `select 1 from item_photos where item_id = $1 and kind = $2 and data_url = $3 limit 1`,
              [u.id, kind, prevUrl],
            );
            if (!hasPrev.length) {
              await client.query(
                `insert into item_photos (item_id, kind, data_url, uploaded_by) values ($1, $2, $3, $4)`,
                [u.id, kind, prevUrl, oldPhotoRow.created_by || ''],
              );
            }
          }
          if (nextUrl && nextUrl !== prevUrl && typeof nextUrl === 'string' && nextUrl.startsWith('data:image/')) {
            const { rows: hasNext } = await client.query(
              `select 1 from item_photos where item_id = $1 and kind = $2 and data_url = $3 limit 1`,
              [u.id, kind, nextUrl],
            );
            if (!hasNext.length) {
              await client.query(
                `insert into item_photos (item_id, kind, data_url, uploaded_by) values ($1, $2, $3, $4)`,
                [u.id, kind, nextUrl, u.created_by || oldPhotoRow.created_by || ''],
              );
            }
          }
        }
      }
    }
    const itemIdMap = [];
    for (const r of inserts) {
      const { rows: insRows } = await client.query(
        `insert into items (${WRITE_FIELDS.join(', ')}) values (${WRITE_FIELDS.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
        WRITE_FIELDS.map((f) => r[f]),
      );
      if (insRows[0]) {
        const newId = Number(insRows[0].id);
        if (r._client_id != null) itemIdMap.push([Number(r._client_id), newId]);
        for (const kind of ['box', 'item']) {
          const url = r[`${kind}_photo`];
          if (url && typeof url === 'string' && url.startsWith('data:image/')) {
            await client.query(
              `insert into item_photos (item_id, kind, data_url, uploaded_by) values ($1, $2, $3, $4)`,
              [newId, kind, url, r.created_by || ''],
            );
          }
        }
      }
    }
    const itemIdLookup = new Map(itemIdMap);
    for (const r of bcInserts) {
      if (itemIdLookup.has(Number(r.item_id))) r.item_id = itemIdLookup.get(Number(r.item_id));
    }

    // Resolve default session_id & warehouse for any legacy client omitting them, AND enforce
    // session/export locks so a stale offline phone can never mutate a frozen/closed session or
    // an already-exported Cycle/EOM count entry.
    const touchedBcIds = [
      ...bcDeletes.map((x) => Number(x)),
      ...bcUpdates.map((u) => Number(u.id)),
    ].filter((n) => Number.isFinite(n));
    const affectedSessionIds = new Set();

    const existingBcMap = new Map();
    if (touchedBcIds.length) {
      const { rows: existingBcs } = await client.query(
        `select id, session_id, warehouse, adjustment_export_id from bin_counts where id = any($1::bigint[])`,
        [touchedBcIds],
      );
      for (const row of existingBcs) {
        existingBcMap.set(Number(row.id), row);
        if (row.adjustment_export_id != null) {
          await client.query('rollback');
          return res.status(409).json({
            error: 'One or more count entries have already been exported to an Inventory Adjustment and are locked.',
            code: 'ENTRY_POSTED',
          });
        }
        if (row.session_id != null) affectedSessionIds.add(Number(row.session_id));
      }
    }

    let activeMap = null;
    if (bcInserts.length) {
      activeMap = await loadActiveSessionMap(client);
      const itemIdsNeedingWh = [...new Set(bcInserts.filter((r) => !r.warehouse).map((r) => Number(r.item_id)).filter(Number.isFinite))];
      const itemWhMap = new Map();
      if (itemIdsNeedingWh.length) {
        const { rows: iRows } = await client.query(`select id, warehouse from items where id = any($1::bigint[])`, [itemIdsNeedingWh]);
        for (const ir of iRows) itemWhMap.set(Number(ir.id), ir.warehouse || '');
      }
      for (const r of bcInserts) {
        if (!r.warehouse) r.warehouse = itemWhMap.get(Number(r.item_id)) || '';
        if (!r.session_id) {
          r.session_id = activeMap.activeByWarehouse[r.warehouse]
            || activeMap.frozenByWarehouse[r.warehouse]
            || activeMap.openingStockSessionId;
        }
        if (r.session_id != null) affectedSessionIds.add(Number(r.session_id));
      }
    }
    for (const u of bcUpdates) {
      if (u.session_id != null) affectedSessionIds.add(Number(u.session_id));
    }

    const sessById = new Map();
    if (affectedSessionIds.size) {
      const { rows: sessRows } = await client.query(
        `select id, name, status, mode, warehouse_scope from count_sessions where id = any($1::bigint[])`,
        [[...affectedSessionIds]],
      );
      for (const s of sessRows) sessById.set(Number(s.id), s);
      const locked = sessRows.find((s) => s.status !== 'open');
      if (locked) {
        await client.query('rollback');
        return res.status(409).json({
          error: `Count session "${locked.name}" is ${locked.status} — reload to switch to an active session.`,
          code: 'SESSION_LOCKED',
        });
      }
      if (OPENING_STOCK_LOCKED && sessRows.some((s) => s.mode === 'opening_stock')) {
        await client.query('rollback');
        return res.status(409).json({
          error: 'Opening Stock cutover is locked — start an active Cycle Count session to record counts.',
          code: 'OPENING_LOCKED',
        });
      }
    }

    // Enforce warehouse scope on Cycle/EOM sessions so a Baesa count can never accidentally
    // land inside a Banawe or Speaker session (or vice versa).
    for (const r of bcInserts) {
      const sess = sessById.get(Number(r.session_id));
      if (sess && sess.mode !== 'opening_stock' && sess.warehouse_scope && sess.warehouse_scope !== 'ALL') {
        const wh = String(r.warehouse || '').trim();
        if (!wh) {
          r.warehouse = sess.warehouse_scope;
        } else if (wh.toLowerCase() !== sess.warehouse_scope.toLowerCase()) {
          await client.query('rollback');
          return res.status(409).json({
            error: `Cannot save a "${wh}" count inside "${sess.name}" (scoped to ${sess.warehouse_scope}). Reload to switch to the active session for your warehouse.`,
            code: 'WAREHOUSE_MISMATCH',
          });
        }
      }
    }
    for (const u of bcUpdates) {
      const existing = existingBcMap.get(Number(u.id));
      const targetSessionId = u.session_id != null ? Number(u.session_id) : (existing ? Number(existing.session_id) : null);
      const sess = targetSessionId != null ? sessById.get(targetSessionId) : null;
      if (sess && sess.mode !== 'opening_stock' && sess.warehouse_scope && sess.warehouse_scope !== 'ALL') {
        const nextWh = ('warehouse' in u ? String(u.warehouse || '') : String(existing?.warehouse || '')).trim();
        if (nextWh && nextWh.toLowerCase() !== sess.warehouse_scope.toLowerCase()) {
          await client.query('rollback');
          return res.status(409).json({
            error: `Cannot move or edit a count for "${nextWh}" inside "${sess.name}" (scoped to ${sess.warehouse_scope}).`,
            code: 'WAREHOUSE_MISMATCH',
          });
        }
      }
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
    const bcIdMap = [];
    for (const r of bcInserts) {
      const { rows: insRows } = await client.query(
        `insert into bin_counts (${BC_FIELDS.join(', ')}) values (${BC_FIELDS.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
        BC_FIELDS.map((f) => r[f]),
      );
      if (r._client_id != null && insRows[0]) bcIdMap.push([Number(r._client_id), Number(insRows[0].id)]);
    }

    await client.query('commit');
    res.json({ ok: true, itemIdMap, bcIdMap });
  } catch (ex) {
    await client.query('rollback');
    const msg = /items_sku_nocase/.test(ex.message) ? 'That SKU already exists.' : ex.message;
    res.status(400).json({ error: msg });
  } finally {
    client.release();
  }
});

// ---------- Append-only Item / Entry Photo Gallery (no overwrite) ----------

app.get('/api/item-photos', async (req, res, next) => {
  try {
    const itemId = Number(req.query.item_id);
    if (!Number.isFinite(itemId)) return res.status(400).json({ error: 'item_id is required.' });
    const { rows } = await pool.query(
      `select p.id, p.item_id, p.bin_count_id, p.kind, p.data_url, p.uploaded_by, p.created_at,
              bc.bin_location, bc.warehouse
         from item_photos p
         left join bin_counts bc on bc.id = p.bin_count_id
        where p.item_id = $1
        order by p.created_at asc, p.id asc`,
      [itemId],
    );
    res.json({ photos: rows });
  } catch (ex) { next(ex); }
});

app.post('/api/item-photos', async (req, res, next) => {
  try {
    const itemId = Number(req.body?.item_id);
    const binCountId = req.body?.bin_count_id != null && req.body?.bin_count_id !== '' ? Number(req.body.bin_count_id) : null;
    const kind = String(req.body?.kind || '').trim();
    const dataUrl = String(req.body?.data_url || '').trim();
    const uploadedBy = String(req.body?.uploaded_by || '').trim();

    if (!Number.isFinite(itemId)) return res.status(400).json({ error: 'item_id is required.' });
    if (kind !== 'box' && kind !== 'item') return res.status(400).json({ error: 'kind must be box or item.' });
    if (!dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'Valid image data URL is required.' });
    if (binCountId !== null && !Number.isFinite(binCountId)) return res.status(400).json({ error: 'Invalid bin_count_id.' });

    const { rows: itemCheck } = await pool.query('select id, box_photo, item_photo from items where id = $1', [itemId]);
    if (!itemCheck.length) return res.status(404).json({ error: 'Item not found.' });

    const { rows } = await pool.query(
      `insert into item_photos (item_id, bin_count_id, kind, data_url, uploaded_by)
       values ($1, $2, $3, $4, $5)
       returning id, item_id, bin_count_id, kind, data_url, uploaded_by, created_at`,
      [itemId, binCountId, kind, dataUrl, uploadedBy],
    );

    // Populate legacy single-column items.box_photo / item_photo ONLY when it is currently empty,
    // so an existing photo is never overwritten and older clients still see has_box_photo/has_item_photo.
    const col = `${kind}_photo`;
    if (!itemCheck[0][col]) {
      await pool.query(`update items set ${col} = $2 where id = $1 and ${col} is null`, [itemId, dataUrl]);
    }

    let binInfo = {};
    if (binCountId !== null) {
      const { rows: bcRows } = await pool.query('select bin_location, warehouse from bin_counts where id = $1', [binCountId]);
      if (bcRows[0]) binInfo = bcRows[0];
    }
    res.status(201).json({ photo: { ...rows[0], ...binInfo } });
  } catch (ex) { next(ex); }
});

app.delete('/api/item-photos/:id', async (req, res, next) => {
  try {
    const photoId = Number(req.params.id);
    if (!Number.isFinite(photoId)) return res.status(400).json({ error: 'Invalid photo id.' });
    const { rows: delRows } = await pool.query(
      `delete from item_photos where id = $1 returning id, item_id, kind, data_url`,
      [photoId],
    );
    if (!delRows.length) return res.status(404).json({ error: 'Photo not found.' });
    const deleted = delRows[0];
    const col = `${deleted.kind}_photo`;
    const { rows: itemRows } = await pool.query(`select ${col} as cur from items where id = $1`, [deleted.item_id]);
    if (itemRows[0] && itemRows[0].cur === deleted.data_url) {
      const { rows: nextRows } = await pool.query(
        `select data_url from item_photos where item_id = $1 and kind = $2 order by created_at desc, id desc limit 1`,
        [deleted.item_id, deleted.kind],
      );
      await pool.query(`update items set ${col} = $2 where id = $1`, [deleted.item_id, nextRows[0]?.data_url || null]);
    }
    res.json({ ok: true, id: deleted.id, item_id: deleted.item_id });
  } catch (ex) { next(ex); }
});

// Does the actual Zoho sync for one non-manual, already-matched item: SKU lookup, per-warehouse /
// per-bin grouping, resolving or creating each bin's Zoho storage location, preserving any other
// warehouse's existing Opening Stock, and (only when commit is true) the real write to Zoho. Pushes
// its outcome into one of result.skipped / result.synced / result.failed — never throws, so a chunk
// of these run concurrently via Promise.all without one item's failure losing the others' results.
async function syncItemToZoho({ item, tag }, { zoho, commit, targetWarehouse, result }) {
  try {
    const zItem = await zoho.findItemBySku(item.sku);
    if (!zItem) { result.skipped.push({ ...tag, reason: 'SKU not found in Zoho.' }); return; }
    const zDetail = (await zoho.call(`/inventory/v1/items/${zItem.item_id}`)).item || zItem;

    // Group Opening Stock rows by each row's warehouse (falling back to item.warehouse) so
    // duplicate bin rows sum cleanly per warehouse.
    const byWh = new Map();
    for (const b of item.bins) {
      const wh = String(b.warehouse || item.warehouse || '').trim();
      if (!byWh.has(wh)) byWh.set(wh, []);
      byWh.get(wh).push(b);
    }

    const zohoRate = Number(zDetail.purchase_rate || zItem.purchase_rate) || 0;
    const rate = zohoRate > 0 ? zohoRate : 1;
    const locationPayloads = [];
    const allNewBins = [];
    const missingWhs = [];

    for (const [wh, whBins] of byWh.entries()) {
      const locationId = await zoho.resolveLocationId(wh);
      if (!locationId) { missingWhs.push(wh || '(blank)'); continue; }
      const hasBins = warehouseHasBins(wh);
      const whTotal = whBins.reduce((sum, b) => sum + Number(b.verifier_count || 0), 0);
      const storages = [];
      if (hasBins) {
        // Combine multiple submitted rows in the same bin so Zoho never receives duplicate storage_ids.
        const binTotals = new Map();
        let missingBinQty = 0;
        for (const b of whBins) {
          const name = String(b.bin_location || '').trim();
          const q = Number(b.verifier_count || 0);
          if (!name) {
            if (q > 0) missingBinQty += q;
            continue;
          }
          const k = name.toLowerCase();
          const prev = binTotals.get(k);
          if (prev) prev.qty += q;
          else binTotals.set(k, { name, qty: q });
        }
        if (missingBinQty > 0) {
          throw new Error(`Missing bin location in ${wh} (qty ${missingBinQty}) — assign a bin before pushing.`);
        }
        const whNewBins = [];
        for (const { name, qty } of binTotals.values()) {
          const zoneName = zoneForBin(wh, item.category, name);
          const r = await zoho.resolveOrCreateStorage(locationId, zoneName, name, commit);
          if (r.noZone) {
            throw new Error(`Zone "${r.zoneName}" not found in Zoho for new bin "${name}" (${wh}).`);
          }
          if (r.storageId) storages.push({ storage_id: r.storageId, in_quantity: String(qty) });
          if (r.created) whNewBins.push({ bin: name, zone: r.zoneName, warehouse: wh });
        }
        if (!storages.length && !whNewBins.length) continue;
        allNewBins.push(...whNewBins);
      }
      locationPayloads.push({ locationId, warehouse: wh, initialStock: whTotal, rate, storages });
    }

    if (!locationPayloads.length) {
      const reason = missingWhs.length
        ? `Warehouse "${missingWhs.join(', ')}" not found in Zoho.`
        : 'No resolvable bins in Zoho.';
      result.skipped.push({ ...tag, reason });
      return;
    }

    // CRITICAL: Zoho PUT /variants/{id}/openingstock replaces the ENTIRE locations[] list and
    // zeroes out any omitted location. Preserve every OTHER location in Zoho that already has
    // initial_stock > 0 (including its live bin balances) so separate per-warehouse uploads
    // never wipe previously uploaded warehouses.
    const touchedLocIds = new Set(locationPayloads.map((l) => String(l.locationId)));
    const preservedWarehouses = [];
    for (const loc of (zDetail.locations || [])) {
      const otherLocId = String(loc.location_id || '');
      const otherInit = Number(loc.initial_stock || 0);
      if (!otherLocId || touchedLocIds.has(otherLocId) || otherInit <= 0) continue;
      const otherName = String(loc.location_name || otherLocId);
      const otherRate = Number(loc.initial_stock_rate) > 0 ? Number(loc.initial_stock_rate) : rate;
      let otherStorages = [];
      if (warehouseHasBins(otherName) && zDetail.is_storage_location_enabled) {
        const liveBins = await zoho.listItemStorages(otherLocId, zItem.item_id);
        const binSum = liveBins.reduce((s, b) => s + Number(b.qty || 0), 0);
        if (binSum !== otherInit) {
          throw new Error(`Cannot safely preserve ${otherName} (initial stock ${otherInit} ≠ current bin sum ${binSum}) — verify stock in Zoho before pushing ${targetWarehouse || 'this item'}.`);
        }
        otherStorages = liveBins.map((b) => ({ storage_id: b.storage_id, in_quantity: String(b.qty) }));
      }
      locationPayloads.push({
        locationId: otherLocId,
        warehouse: otherName,
        initialStock: otherInit,
        rate: otherRate,
        storages: otherStorages,
      });
      preservedWarehouses.push({ warehouse: otherName, qty: otherInit });
    }

    const needsEnableBinTracking = !zDetail.is_storage_location_enabled;
    const pushedWarehouses = locationPayloads.filter((l) => touchedLocIds.has(String(l.locationId)));
    const pushedTotal = pushedWarehouses.reduce((sum, l) => sum + l.initialStock, 0);
    if (commit) {
      if (needsEnableBinTracking) {
        await zoho.enableBinTracking(zItem.item_id);
      }
      await zoho.pushOpeningStock(zItem.item_id, locationPayloads);
    }
    result.synced.push({
      ...tag,
      qty: pushedTotal,
      warehouses: pushedWarehouses.map((l) => ({ warehouse: l.warehouse, qty: l.initialStock })),
      preservedWarehouses,
      placeholderRate: zohoRate <= 0,
      binTrackingAutoEnabled: needsEnableBinTracking,
      newBins: allNewBins,
      mergedFrom: item.mergedFrom || [],
    });
  } catch (ex) {
    result.failed.push({ ...tag, error: ex.message });
  }
}

// Runs a chunk of items through syncItemToZoho with bounded concurrency. Zoho Inventory also caps
// an organization at a small number of concurrent requests (as low as 5 on its Free plan) — 3 items
// at a time, each making several sequential calls itself, stays safely under that regardless of the
// request/minute pacing, which zoho-client.mjs's shared rateGate() now enforces across every call
// from this process (not just within one chunk), so many page requests back to back can't each
// independently blow past the limit before any 429 ever comes back.
const SYNC_CHUNK = 3;
async function syncItemsToZoho(toSync, ctx) {
  for (let si = 0; si < toSync.length; si += SYNC_CHUNK) {
    const chunk = toSync.slice(si, si + SYNC_CHUNK);
    await Promise.all(chunk.map((entry) => syncItemToZoho(entry, ctx)));
  }
}

// Sorts items with a submitted bin into result.manual (cached Zoho-check status) / needsCheck (no
// cached status yet) or toSync (non-manual, matched — needs the real Zoho sync above), and
// result.mismatched for any item with a Counter/Verifier disagreement on any submitted bin.
function triageItems(items, result) {
  const needsCheck = [];
  const toSync = [];
  for (const item of items) {
    const tag = { sku: item.sku, item_name: item.item_name };
    if (item.source === 'manual') {
      const manualTag = { ...tag, id: item.id };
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

    toSync.push({ item, tag });
  }
  return { needsCheck, toSync };
}

// First-time (never-cached) manual items still need a live Zoho lookup — done in small chunks
// rather than one at a time (slow) or all at once (bursts every pending lookup at Zoho's API in
// the same instant, risking its rate limit for no real benefit once this list is short-lived).
async function checkManualItems(needsCheck, zoho, result) {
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
}

// Flattened [manualId, target] pairs from CUSTOMIZED_ITEM_MERGE_MAP, plus every numeric target id —
// the fixed, small set of items the 'merge' phase below always handles together in one request, kept
// out of the paginated 'page' phase so a merge pair can never be split across two different pages
// (which would silently drop or double-count the merged-in quantity).
const MERGE_PHASE_IDS = [
  ...CUSTOMIZED_ITEM_MERGE_MAP.keys(),
  ...[...CUSTOMIZED_ITEM_MERGE_MAP.values()].filter((v) => typeof v === 'number'),
];

// Creates, in Zoho, every bin name that submitted counting for a warehouse uses but Zoho doesn't
// have yet — a standalone pass with no item sync or opening-stock write at all, for the manual CSV
// upload path (Export -> Zoho Opening Balance): Zoho's own CSV import rejects a row outright
// ("Invalid value passed for bin Name") if its Bin Name isn't already a real bin there, unlike the
// live API push above, which creates a missing bin inline as part of pushing that item. Reuses the
// exact same resolveOrCreateStorage()/zoneForBin() logic as that push, just run once per distinct
// (warehouse, category, bin name) instead of once per item — a warehouse has at most a few hundred
// distinct bins (HC WH3 BAESA has 265+), far fewer than its items, so this safely runs as one pass
// with no pagination needed.
// Same distinct (warehouse, category, bin) discovery as /api/ensure-bins below, but with no Zoho
// write at all — just the local query plus the same zoneForBin() mapping, so it works even while
// Zoho's own API call quota is exhausted (see /api/ensure-bins' own comment). Matches the columns of
// Zoho's own Bins import template (Bin Name, Warehouse Name, Status, Zone Name, Description) so the
// CSV this produces can be uploaded there directly, same idea as the Opening Balance CSV export.
//
// Also marks each row existsInZoho via one list-only call per warehouse (listExistingBinNames —
// /inventory/v1/storagelocations, same as /api/ensure-bins already pages through, just without ever
// calling resolveOrCreateStorage's create step) so the preview/CSV can tell a genuinely new bin apart
// from one already in Zoho. Best-effort: if that call fails for any reason (quota exhausted, Zoho
// down, warehouse not yet in Zoho), every row's existsInZoho is just left null rather than failing
// the whole preview — the CSV itself still works the same either way, this only adds information.
app.get('/api/bins-csv-preview', async (req, res, next) => {
  const wh = String(req.query?.warehouse || '').trim();
  if (!wh || !VALID_CYCLE_WAREHOUSES.has(wh)) {
    return res.status(400).json({ error: `Invalid warehouse "${wh}". Must be one of: ${[...VALID_CYCLE_WAREHOUSES].join(', ')}.` });
  }
  if (!warehouseHasBins(wh)) return res.json({ warehouse: wh, rows: [], zohoCheck: 'not_applicable' });
  try {
    const { rows } = await pool.query(`
      select distinct coalesce(nullif(i.category, ''), 'Default Zone') as category,
             trim(bc.bin_location) as bin_name
      from bin_counts bc join items i on i.id = bc.item_id
      join count_sessions cs on cs.id = bc.session_id and cs.mode = 'opening_stock'
      where bc.submitted = 1 and i.source <> 'manual' and trim(coalesce(bc.bin_location, '')) <> ''
        and lower(trim(coalesce(nullif(bc.warehouse, ''), i.warehouse))) = lower($1)
      order by bin_name
    `, [wh]);
    let existingBinNames = null, zohoCheck = 'skipped';
    try {
      const locationId = await zohoClient.resolveLocationId(wh);
      if (locationId) { existingBinNames = await zohoClient.listExistingBinNames(locationId); zohoCheck = 'ok'; }
      else zohoCheck = 'warehouse_not_found';
    } catch (ex) {
      zohoCheck = 'failed';
      console.log(`[bins-csv-preview] Zoho existing-bin check failed for ${wh}: ${ex.message}`);
    }
    const out = rows.map(({ category, bin_name }) => ({
      bin_name, warehouse: wh, zone: zoneForBin(wh, category, bin_name),
      existsInZoho: existingBinNames ? existingBinNames.has(bin_name.trim().toLowerCase()) : null,
    }));
    res.json({ warehouse: wh, rows: out, zohoCheck });
  } catch (ex) { next(ex); }
});

app.post('/api/ensure-bins', async (req, res, next) => {
  const wh = String(req.body?.warehouse || '').trim();
  if (!wh || !VALID_CYCLE_WAREHOUSES.has(wh)) {
    return res.status(400).json({ error: `Invalid warehouse "${wh}". Must be one of: ${[...VALID_CYCLE_WAREHOUSES].join(', ')}.` });
  }
  if (!warehouseHasBins(wh)) return res.json({ warehouse: wh, created: [], alreadyExisted: [], failed: [] });
  try {
    const { rows } = await pool.query(`
      select distinct coalesce(nullif(i.category, ''), 'Default Zone') as category,
             trim(bc.bin_location) as bin_name
      from bin_counts bc join items i on i.id = bc.item_id
      join count_sessions cs on cs.id = bc.session_id and cs.mode = 'opening_stock'
      where bc.submitted = 1 and i.source <> 'manual' and trim(coalesce(bc.bin_location, '')) <> ''
        and lower(trim(coalesce(nullif(bc.warehouse, ''), i.warehouse))) = lower($1)
      order by bin_name
    `, [wh]);
    const zoho = zohoClient;
    const locationId = await zoho.resolveLocationId(wh);
    if (!locationId) return res.status(400).json({ error: `Warehouse "${wh}" not found in Zoho.` });
    const created = [], alreadyExisted = [], failed = [];
    for (const { category, bin_name } of rows) {
      const zoneName = zoneForBin(wh, category, bin_name);
      try {
        const r = await zoho.resolveOrCreateStorage(locationId, zoneName, bin_name, true);
        if (r.noZone) { failed.push({ bin: bin_name, zone: zoneName, error: `Zone "${zoneName}" not found in Zoho.` }); continue; }
        (r.created ? created : alreadyExisted).push({ bin: bin_name, zone: zoneName });
      } catch (ex) {
        failed.push({ bin: bin_name, zone: zoneName, error: ex.message });
      }
    }
    res.json({ warehouse: wh, created, alreadyExisted, failed });
  } catch (ex) { next(ex); }
});

// Pushes Opening Stock to Zoho for every item with at least one submitted bin count, EXCEPT:
// manually-added items (source = 'manual' — not from the official Zoho/CSV catalog, so there's
// nothing in Zoho to match by SKU) and any item with a submitted bin where Counter and Verifier
// disagree (the whole item is held out, not just that one bin — a silent partial push would be
// more confusing than an explicit flag). The one exception to the manual-item exclusion is
// CUSTOMIZED_ITEM_MERGE_MAP: a manual item listed there records a one-off customized piece that
// Zoho only tracks under one shared SKU per product family, so its bins are folded into that real
// Zoho item before this runs rather than being excluded forever. commit=false (the default) does
// every Zoho lookup but skips the actual openingstock write, so the web app can show an accurate
// preview before the user commits to a real, live write to Zoho.
//
// A full warehouse can have thousands of items with submitted bins, each needing several sequential
// Zoho API calls — far too slow to finish inside one HTTP request before a proxy (Railway's 502'd in
// practice) times it out. Split across two request "phases" the client calls in sequence (see
// runOpeningStockPass in ItemChecker.html): phase 'merge' always runs first, alone, over the small
// fixed MERGE_PHASE_IDS set (so a merge pair is never split across pages — see MERGE_PHASE_IDS);
// phase 'page' then loops over everything else in small, paginated chunks (offset/limit) until the
// client sees hasMore: false. The client accumulates both phases' result arrays into one combined
// result and renders it exactly once, at the end, exactly as if this had all been one request.
app.post('/api/create-opening-stock', async (req, res, next) => {
  console.log(`[opening-stock] request received: phase=${req.body?.phase} warehouse=${req.body?.warehouse} offset=${req.body?.offset} limit=${req.body?.limit} commit=${req.body?.commit}`);
  if (OPENING_STOCK_LOCKED) {
    return res.status(403).json({
      error: 'Opening Stock push is locked after cutover (OPENING_STOCK_LOCKED=1). Use Cycle Count / End-of-Month Count to generate Inventory Adjustments.',
    });
  }
  const commit = req.body?.commit === true;
  const rawWh = String(req.body?.warehouse || '').trim();
  const targetWarehouse = rawWh && rawWh.toUpperCase() !== 'ALL' ? rawWh : '';
  if (targetWarehouse && !VALID_CYCLE_WAREHOUSES.has(targetWarehouse)) {
    return res.status(400).json({ error: `Invalid warehouse "${targetWarehouse}". Must be one of: ${[...VALID_CYCLE_WAREHOUSES].join(', ')}.` });
  }
  const phase = req.body?.phase === 'page' ? 'page' : 'merge';
  // Capped server-side regardless of what the client asks for, so a bad/old client can't request an
  // unsafely large page that times out the same way the old single-request version did.
  const limit = Math.max(1, Math.min(100, Number(req.body?.limit) || 50));
  const offset = Math.max(0, Number(req.body?.offset) || 0);
  try {
    // Strictly scoped to `mode = 'opening_stock'` sessions so Cycle/EOM counts can never leak into
    // an Opening Stock push. When `targetWarehouse` is provided, filter rows strictly to that warehouse
    // so mismatches in another warehouse never block uploading the selected warehouse.
    const whParams = [];
    const whFilterSql = (() => {
      if (!targetWarehouse) return '';
      whParams.push(targetWarehouse);
      return `and lower(trim(coalesce(nullif(bc.warehouse, ''), i.warehouse))) = lower($${whParams.length})`;
    })();

    const result = { synced: [], mismatched: [], manual: [], skipped: [], failed: [], deletedDuplicates: [], warehouse: targetWarehouse || 'ALL', phase };
    const zoho = zohoClient;

    if (phase === 'merge') {
      // The small, fixed set of manual rows + their canonical Zoho-SKU targets (see MERGE_PHASE_IDS)
      // — always processed together in this one request, never split across the paginated phase
      // below, so a merge pair can never be split across two different pages.
      whParams.push(MERGE_PHASE_IDS);
      const { rows } = await pool.query(`
        select i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source,
               i.zoho_check_status, i.zoho_check_name,
               json_agg(json_build_object('warehouse', bc.warehouse, 'bin_location', bc.bin_location, 'counter_count', bc.counter_count, 'verifier_count', bc.verifier_count) order by bc.id) as bins
        from items i
        join bin_counts bc on bc.item_id = i.id and bc.submitted = 1 ${whFilterSql}
        join count_sessions cs on cs.id = bc.session_id and cs.mode = 'opening_stock'
        where i.id = any($${whParams.length}::bigint[])
        group by i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source,
                 i.zoho_check_status, i.zoho_check_name
      `, whParams);

      // Fold each mapped customized manual item's submitted bins into its one real Zoho item (see
      // CUSTOMIZED_ITEM_MERGE_MAP) before any per-item processing below, so the existing per-warehouse
      // / per-bin grouping and Zoho sync logic runs on the merged total exactly like any normal item —
      // no separate merge-aware code path needed past this point. The manual rows themselves are left
      // untouched in the database; only this in-memory preview/push list is affected.
      const rowsById = new Map(rows.map((r) => [r.id, r]));
      const rowsBySku = new Map(rows.map((r) => [String(r.sku || '').trim().toLowerCase(), r]));
      const mergedAwayIds = new Set();
      for (const [manualId, target] of CUSTOMIZED_ITEM_MERGE_MAP) {
        const manualRow = rowsById.get(manualId);
        if (!manualRow) continue; // no submitted bins for this manual item in this warehouse scope
        const isSkuTarget = typeof target === 'string';
        const targetKey = isSkuTarget ? target.trim().toLowerCase() : target;
        let targetRow = isSkuTarget ? rowsBySku.get(targetKey) : rowsById.get(targetKey);
        if (!targetRow) {
          if (isSkuTarget) {
            // Brand-new Zoho item with no local catalog row at all yet — synthesize a minimal
            // import-source row carrying only its real Zoho SKU text; findItemBySku resolves it in
            // Zoho directly below, exactly like any normal catalog item.
            targetRow = { id: `sku:${target}`, item_name: target, sku: target, warehouse: '', category: 'Customized', physical_stock: 0, source: 'import', bins: [] };
            rowsBySku.set(targetKey, targetRow);
          } else {
            // The canonical Zoho item had no submitted bins of its own yet — look it up fresh so the
            // merge still has an item_name/sku/category to push under.
            const { rows: targetLookup } = await pool.query(
              `select id, item_name, sku, warehouse, category, physical_stock, source, zoho_check_status, zoho_check_name
                 from items where id = $1`,
              [targetKey],
            );
            if (!targetLookup.length) continue; // target item id doesn't exist — skip rather than guess
            targetRow = { ...targetLookup[0], bins: [] };
            rowsById.set(targetKey, targetRow);
          }
          rows.push(targetRow);
        }
        targetRow.bins = [...targetRow.bins, ...manualRow.bins];
        targetRow.mergedFrom = [...(targetRow.mergedFrom || []), { id: manualRow.id, sku: manualRow.sku, item_name: manualRow.item_name }];
        mergedAwayIds.add(manualId);
      }
      const mergedRows = rows.filter((r) => !mergedAwayIds.has(r.id));

      const { needsCheck, toSync } = triageItems(mergedRows, result);
      await syncItemsToZoho(toSync, { zoho, commit, targetWarehouse, result });
      await checkManualItems(needsCheck, zoho, result);

      // Clean up known duplicate catalog rows (see DUPLICATE_ITEM_IDS_TO_DELETE) in the same request
      // that actually commits a push, so the cleanup and the push that made it safe go out together.
      // Re-checks for stock/submitted counts right before deleting (not just at mapping-review time)
      // so a row that picked up activity since then is left alone instead of silently deleted.
      if (commit && DUPLICATE_ITEM_IDS_TO_DELETE.length) {
        for (const dupId of DUPLICATE_ITEM_IDS_TO_DELETE) {
          const { rows: dupRows } = await pool.query(
            `select i.id, i.sku, i.physical_stock,
                    exists(select 1 from bin_counts bc where bc.item_id = i.id and bc.submitted = 1) as has_submitted
               from items i where i.id = $1`,
            [dupId],
          );
          const dup = dupRows[0];
          if (!dup) continue;
          if (dup.physical_stock > 0 || dup.has_submitted) {
            result.failed.push({ sku: dup.sku, item_name: dup.sku, error: `Duplicate item ${dupId} now has stock/counts — not deleted, review manually.` });
            continue;
          }
          await pool.query('delete from items where id = $1', [dupId]);
          result.deletedDuplicates.push({ id: dupId, sku: dup.sku });
        }
      }

      return res.json({ ...result, committed: commit });
    }

    // phase === 'page': everything NOT in the merge-phase set, paginated by a stable `order by i.id`
    // (not item_name, which collides/reorders and is unsafe to page by) so offset/limit never skips
    // or repeats a row across consecutive calls.
    whParams.push(MERGE_PHASE_IDS);
    const excludeMergeSql = `and i.id <> all($${whParams.length}::bigint[])`;
    const limitParamIdx = whParams.length + 1;
    const offsetParamIdx = whParams.length + 2;
    console.log('[opening-stock] page phase: running db query...');
    const { rows } = await pool.query(`
      select i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source,
             i.zoho_check_status, i.zoho_check_name,
             count(*) over() as total_items,
             json_agg(json_build_object('warehouse', bc.warehouse, 'bin_location', bc.bin_location, 'counter_count', bc.counter_count, 'verifier_count', bc.verifier_count) order by bc.id) as bins
      from items i
      join bin_counts bc on bc.item_id = i.id and bc.submitted = 1 ${whFilterSql}
      join count_sessions cs on cs.id = bc.session_id and cs.mode = 'opening_stock'
      where true ${excludeMergeSql}
      group by i.id, i.item_name, i.sku, i.warehouse, i.category, i.physical_stock, i.source,
               i.zoho_check_status, i.zoho_check_name
      order by i.id
      limit $${limitParamIdx} offset $${offsetParamIdx}
    `, [...whParams, limit, offset]);
    console.log(`[opening-stock] page phase: db query done, ${rows.length} rows`);

    const totalItems = rows.length ? Number(rows[0].total_items) : 0;
    const { needsCheck, toSync } = triageItems(rows, result);
    console.log(`[opening-stock] page phase: syncing ${toSync.length} items to zoho...`);
    await syncItemsToZoho(toSync, { zoho, commit, targetWarehouse, result });
    console.log('[opening-stock] page phase: sync done, checking manual items...');
    await checkManualItems(needsCheck, zoho, result);
    console.log('[opening-stock] page phase: done, responding');

    res.json({
      ...result,
      committed: commit,
      offset,
      limit,
      totalItems,
      hasMore: offset + rows.length < totalItems,
    });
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

// ---------- Count Sessions & Cycle/EOM -> Inventory-Subsystem Adjustments ----------

app.get('/api/sessions', async (req, res, next) => {
  try {
    const subsystem = createSubsystemClient();
    const { rows } = await pool.query(`
      select cs.*,
             coalesce(bc.entry_count, 0)::int as entry_count,
             coalesce(bc.submitted_count, 0)::int as submitted_count,
             coalesce(bc.posted_count, 0)::int as posted_count,
             coalesce(sb.baseline_count, 0)::int as baseline_count,
             coalesce(ae.export_count, 0)::int as export_count
      from count_sessions cs
      left join (
        select session_id,
               count(*) as entry_count,
               sum(case when submitted = 1 then 1 else 0 end) as submitted_count,
               sum(case when adjustment_export_id is not null then 1 else 0 end) as posted_count
        from bin_counts
        group by session_id
      ) bc on bc.session_id = cs.id
      left join (
        select session_id, count(*) as baseline_count from session_baselines group by session_id
      ) sb on sb.session_id = cs.id
      left join (
        select session_id, count(*) as export_count from adjustment_exports where status = 'created' group by session_id
      ) ae on ae.session_id = cs.id
      order by (case when cs.mode = 'opening_stock' then 0 else 1 end), cs.created_at desc, cs.id desc
    `);
    const activeByWarehouse = {};
    const frozenByWarehouse = {};
    let openingStockSessionId = null;
    let openingStockRow = null;
    for (const s of rows) {
      if (s.mode === 'opening_stock' && openingStockSessionId === null) {
        openingStockSessionId = Number(s.id);
        openingStockRow = s;
      }
      if (s.mode !== 'opening_stock' && s.warehouse_scope !== 'ALL') {
        if (s.status === 'open' && !activeByWarehouse[s.warehouse_scope]) {
          activeByWarehouse[s.warehouse_scope] = Number(s.id);
        } else if (s.status === 'frozen' && !frozenByWarehouse[s.warehouse_scope]) {
          frozenByWarehouse[s.warehouse_scope] = Number(s.id);
        }
      }
    }
    for (const wh of Object.keys(activeByWarehouse)) delete frozenByWarehouse[wh];
    res.json({
      sessions: rows,
      activeByWarehouse,
      frozenByWarehouse,
      openingStockSessionId,
      openingStockLocked: OPENING_STOCK_LOCKED || Boolean(openingStockRow && openingStockRow.status !== 'open'),
      subsystemConfigured: subsystem.isConfigured(),
      subsystemPublicUrl: subsystem.publicUrl,
    });
  } catch (ex) { next(ex); }
});

app.post('/api/sessions', async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const mode = String(req.body?.mode || '').trim();
    const warehouseScope = String(req.body?.warehouse_scope || '').trim();
    const countDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.count_date || ''))
      ? String(req.body.count_date)
      : new Date().toISOString().slice(0, 10);
    const notes = String(req.body?.notes || '').trim();
    const createdBy = String(req.body?.created_by || '').trim();

    if (!name) return res.status(400).json({ error: 'Session name is required.' });
    if (!['cycle_count', 'eom_count'].includes(mode)) {
      return res.status(400).json({ error: 'Mode must be cycle_count or eom_count.' });
    }
    if (!VALID_CYCLE_WAREHOUSES.has(warehouseScope)) {
      return res.status(400).json({ error: `Warehouse must be one of: ${[...VALID_CYCLE_WAREHOUSES].join(', ')}.` });
    }

    const { rows } = await pool.query(
      `insert into count_sessions (name, mode, status, warehouse_scope, count_date, notes, created_by)
       values ($1, $2, 'open', $3, $4, $5, $6)
       returning *`,
      [name, mode, warehouseScope, countDate, notes, createdBy],
    );
    res.status(201).json({ session: rows[0] });
  } catch (ex) {
    if (/count_sessions_one_open_per_wh/.test(ex.message)) {
      return res.status(409).json({
        error: `${req.body?.warehouse_scope} already has an open Cycle/EOM count session. Freeze or close it before opening another.`,
      });
    }
    next(ex);
  }
});

app.post('/api/sessions/:id/status', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.id);
    const status = String(req.body?.status || '').trim();
    if (!Number.isFinite(sessionId)) return res.status(400).json({ error: 'Invalid session id.' });
    if (!['open', 'frozen', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Status must be open, frozen, or closed.' });
    }
    const { rows: cur } = await pool.query('select * from count_sessions where id = $1', [sessionId]);
    if (!cur.length) return res.status(404).json({ error: 'Session not found.' });
    const { rows } = await pool.query(
      `update count_sessions
       set status = $2, closed_at = case when $2 = 'closed' then now() else null end
       where id = $1
       returning *`,
      [sessionId, status],
    );
    res.json({ session: rows[0] });
  } catch (ex) {
    if (/count_sessions_one_open_per_wh/.test(ex.message)) {
      return res.status(409).json({
        error: 'That warehouse already has another open Cycle/EOM session. Close or freeze it first.',
      });
    }
    next(ex);
  }
});

app.get('/api/subsystem/meta', async (req, res, next) => {
  try {
    const subsystem = createSubsystemClient();
    if (!subsystem.isConfigured()) {
      return res.json({
        configured: false,
        publicUrl: subsystem.publicUrl,
        warehouses: [],
        reasons: [],
        ia_fields: { accounts: [], branches: [], sub_reasons: [] },
      });
    }
    const meta = await subsystem.getMeta();
    res.json({ configured: true, publicUrl: subsystem.publicUrl, ...meta });
  } catch (ex) {
    res.status(502).json({ configured: true, error: ex.message });
  }
});

// Persists Zoho SOH baseline rows into session_baselines for Live Drift Check.
// - overwrite: true  (explicit Capture Baseline button) updates existing baselines with fresh Zoho SOH.
// - overwrite: false (auto-baseline on first Preview) only inserts missing rows so earlier snapshots stay intact.
// - extraCountedBinsBySku: Map<lowerSku, Set<binName>> ensures counted bins that currently hold 0 stock
//   in Zoho also get an explicit 0-qty baseline row (so a later receipt 0 -> N is still caught as drift).
async function upsertBaselinesFromSnapshot(sessionId, warehouseScope, snap, { overwrite = true, extraCountedBinsBySku = new Map() } = {}) {
  const snapItems = snap.items || [];
  if (!snapItems.length) return 0;
  const skus = [...new Set(snapItems.flatMap((it) => [it.requested_sku, it.sku]).filter(Boolean).map((s) => String(s).toLowerCase()))];
  if (!skus.length) return 0;

  const { rows: itemRows } = await pool.query(
    `select id, lower(sku) as lsku from items where lower(sku) = any($1::text[])`,
    [skus],
  );
  const itemIdBySku = new Map(itemRows.map((r) => [r.lsku, Number(r.id)]));

  const conflictClause = overwrite
    ? `do update set zoho_item_id=excluded.zoho_item_id, zoho_storage_id=excluded.zoho_storage_id, system_qty=excluded.system_qty, committed_stock=excluded.committed_stock, unit_cost=excluded.unit_cost, snapshot_at=excluded.snapshot_at`
    : `do nothing`;
  const whBinByName = new Map((snap.warehouse_bins || []).map((wb) => [String(wb.bin_name || '').trim().toLowerCase(), wb]));

  let savedRows = 0;
  const client = await pool.connect();
  try {
    await client.query('begin');
    for (const it of snapItems) {
      const reqLower = String(it.requested_sku || it.sku || '').toLowerCase();
      const skuLower = String(it.sku || '').toLowerCase();
      const itemId = itemIdBySku.get(reqLower) || itemIdBySku.get(skuLower);
      if (!itemId) continue;

      if (snap.warehouse?.bin_tracked) {
        const seenBins = new Set();
        for (const b of it.bins || []) {
          const bName = String(b.bin_name || '').trim();
          if (!bName) continue;
          seenBins.add(bName.toLowerCase());
          const r = await client.query(
            `insert into session_baselines (session_id, item_id, sku, warehouse, bin_location, zoho_item_id, zoho_storage_id, system_qty, committed_stock, unit_cost, snapshot_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             on conflict (session_id, item_id, warehouse, bin_location) ${conflictClause}`,
            [sessionId, itemId, it.sku, warehouseScope, bName, it.zoho_item_id, b.storage_id || '', Math.round(Number(b.qty) || 0), Math.round(Number(it.committed_stock) || 0), Number(it.unit_cost) || 0, snap.captured_at],
          );
          savedRows += r.rowCount || 0;
        }
        // Record 0-stock baseline rows for counted bins that currently hold 0 balance in Zoho.
        const countedBins = extraCountedBinsBySku.get(reqLower) || extraCountedBinsBySku.get(skuLower) || new Set();
        for (const cb of countedBins) {
          const bName = String(cb || '').trim();
          if (!bName || seenBins.has(bName.toLowerCase())) continue;
          seenBins.add(bName.toLowerCase());
          const wb = whBinByName.get(bName.toLowerCase());
          const r = await client.query(
            `insert into session_baselines (session_id, item_id, sku, warehouse, bin_location, zoho_item_id, zoho_storage_id, system_qty, committed_stock, unit_cost, snapshot_at)
             values ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10)
             on conflict (session_id, item_id, warehouse, bin_location) ${conflictClause}`,
            [sessionId, itemId, it.sku, warehouseScope, bName, it.zoho_item_id, wb?.storage_id || '', Math.round(Number(it.committed_stock) || 0), Number(it.unit_cost) || 0, snap.captured_at],
          );
          savedRows += r.rowCount || 0;
        }
      } else {
        const r = await client.query(
          `insert into session_baselines (session_id, item_id, sku, warehouse, bin_location, zoho_item_id, zoho_storage_id, system_qty, committed_stock, unit_cost, snapshot_at)
           values ($1,$2,$3,$4,'',$5,'',$6,$7,$8,$9)
           on conflict (session_id, item_id, warehouse, bin_location) ${conflictClause}`,
          [sessionId, itemId, it.sku, warehouseScope, it.zoho_item_id, Math.round(Number(it.stock_on_hand) || 0), Math.round(Number(it.committed_stock) || 0), Number(it.unit_cost) || 0, snap.captured_at],
        );
        savedRows += r.rowCount || 0;
      }
    }
    if (overwrite || savedRows > 0) {
      await client.query(
        overwrite
          ? 'update count_sessions set baseline_captured_at = $2 where id = $1'
          : 'update count_sessions set baseline_captured_at = coalesce(baseline_captured_at, $2) where id = $1',
        [sessionId, snap.captured_at],
      );
    }
    await client.query('commit');
  } catch (ex) {
    await client.query('rollback');
    throw ex;
  } finally {
    client.release();
  }
  return savedRows;
}

// Captures a Zoho Stock on Hand baseline snapshot into session_baselines for Cycle/EOM drift detection.
app.post('/api/sessions/:id/capture-baseline', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.id);
    const { rows: sRows } = await pool.query('select * from count_sessions where id = $1', [sessionId]);
    if (!sRows.length) return res.status(404).json({ error: 'Session not found.' });
    const session = sRows[0];
    if (session.mode === 'opening_stock') {
      return res.status(400).json({ error: 'Opening Stock sessions do not use Cycle/EOM stock baselines.' });
    }

    const subsystem = createSubsystemClient();
    const { rows: countedRows } = await pool.query(
      `select distinct i.sku, bc.bin_location from bin_counts bc join items i on i.id = bc.item_id where bc.session_id = $1 and i.source <> 'manual'`,
      [sessionId],
    );
    const extraCountedBinsBySku = new Map();
    for (const cr of countedRows) {
      const k = String(cr.sku || '').toLowerCase();
      if (!extraCountedBinsBySku.has(k)) extraCountedBinsBySku.set(k, new Set());
      if (cr.bin_location) extraCountedBinsBySku.get(k).add(cr.bin_location);
    }

    let skus = Array.isArray(req.body?.skus) ? req.body.skus.map((s) => String(s || '').trim()).filter(Boolean) : [];
    if (!skus.length) {
      skus = [...new Set(countedRows.map((r) => r.sku))];
    }
    if (!skus.length) {
      return res.status(400).json({ error: 'No counted SKUs to snapshot yet (or pass skus[] explicitly).' });
    }

    const snap = await subsystem.stockSnapshot(session.warehouse_scope, skus);
    const savedRows = await upsertBaselinesFromSnapshot(sessionId, session.warehouse_scope, snap, {
      overwrite: true,
      extraCountedBinsBySku,
    });

    res.json({
      ok: true,
      captured_at: snap.captured_at,
      saved_rows: savedRows,
      missing_skus: snap.missing_skus,
      failed_skus: snap.failed_skus,
    });
  } catch (ex) { next(ex); }
});

async function buildSessionVarianceContext(sessionId, { includeDrifted = false } = {}) {
  const { rows: sRows } = await pool.query('select * from count_sessions where id = $1', [sessionId]);
  if (!sRows.length) {
    const err = new Error('Count session not found.');
    err.status = 404;
    throw err;
  }
  const session = sRows[0];
  if (session.mode === 'opening_stock') {
    const err = new Error('Opening Stock sessions use Create Opening Stock, not Inventory Adjustment.');
    err.status = 400;
    throw err;
  }

  const { rows: itemsWithBins } = await pool.query(`
    select i.id, i.item_name, i.sku, i.warehouse, i.category, i.source,
           json_agg(json_build_object(
             'id', bc.id,
             'warehouse', bc.warehouse,
             'bin_location', bc.bin_location,
             'counter_count', bc.counter_count,
             'verifier_count', bc.verifier_count,
             'counter_name', bc.counter_name,
             'verifier_name', bc.verifier_name,
             'commitment_type', bc.commitment_type,
             'commitment_qty', bc.commitment_qty,
             'adjustment_export_id', bc.adjustment_export_id
           ) order by bc.id) as bins
    from items i
    join bin_counts bc on bc.item_id = i.id and bc.session_id = $1 and bc.submitted = 1
    group by i.id, i.item_name, i.sku, i.warehouse, i.category, i.source
    order by i.item_name
  `, [sessionId]);

  const { rows: baselines } = await pool.query(
    `select * from session_baselines where session_id = $1 order by id`,
    [sessionId],
  );
  const { rows: exportsLog } = await pool.query(
    `select id, warehouse, batch_index, idempotency_key, status, subsystem_request_id, subsystem_request_no, subsystem_status, line_count, error_message, created_by, created_at
     from adjustment_exports where session_id = $1 order by id desc`,
    [sessionId],
  );

  // Pull live Zoho stock via Inventory-Subsystem for every non-manual, matched, unposted SKU in this session
  const candidateSkus = [];
  for (const it of itemsWithBins) {
    if (it.source === 'manual') continue;
    const hasMismatch = it.bins.some((b) => b.counter_count == null || b.verifier_count == null || Number(b.counter_count) !== Number(b.verifier_count));
    if (hasMismatch) continue;
    if (it.bins.some((b) => !b.adjustment_export_id)) candidateSkus.push(it.sku);
  }

  const subsystem = createSubsystemClient();
  const liveSnapshot = candidateSkus.length
    ? await subsystem.stockSnapshot(session.warehouse_scope, candidateSkus)
    : { captured_at: new Date().toISOString(), warehouse: { name: session.warehouse_scope, bin_tracked: warehouseHasBins(session.warehouse_scope) }, items: [], missing_skus: [], failed_skus: [] };

  // Detect potential IA-1 cross-warehouse opposite variances against other open Cycle/EOM sessions
  // that have captured baselines. Aggregate bin_counts per (session, item, lower(bin)) first so
  // multiple count rows in the same bin never double-count baseline_qty, and match bin names case-insensitively.
  const otherOpenVariances = [];
  if (candidateSkus.length) {
    const { rows: otherRows } = await pool.query(`
      with other_bins as (
        select cs.id as session_id, cs.warehouse_scope as warehouse, cs.name as session_name,
               i.id as item_id, i.sku, lower(trim(bc.bin_location)) as lbin,
               sum(bc.verifier_count)::int as counted_qty
        from bin_counts bc
        join items i on i.id = bc.item_id
        join count_sessions cs on cs.id = bc.session_id
        where cs.id <> $1
          and cs.mode <> 'opening_stock'
          and cs.status in ('open', 'frozen')
          and cs.warehouse_scope <> $2
          and bc.submitted = 1
          and bc.counter_count = bc.verifier_count
          and lower(i.sku) = any($3::text[])
        group by cs.id, cs.warehouse_scope, cs.name, i.id, i.sku, lower(trim(bc.bin_location))
      )
      select ob.sku, ob.warehouse, ob.session_name,
             sum(ob.counted_qty)::int as counted_qty,
             coalesce(sum(sb.system_qty), 0)::int as baseline_qty,
             count(sb.id)::int as has_baseline
      from other_bins ob
      left join session_baselines sb
        on sb.session_id = ob.session_id
       and sb.item_id = ob.item_id
       and lower(trim(sb.bin_location)) = ob.lbin
      group by ob.sku, ob.warehouse, ob.session_name
    `, [sessionId, session.warehouse_scope, candidateSkus.map((s) => s.toLowerCase())]);
    for (const r of otherRows) {
      if (r.has_baseline > 0) {
        const delta = Number(r.counted_qty) - Number(r.baseline_qty);
        if (delta !== 0) otherOpenVariances.push({ sku: r.sku, warehouse: r.warehouse, session_name: r.session_name, delta });
      }
    }
  }

  const variance = computeSessionVariance({
    session,
    itemsWithBins,
    baselines,
    liveSnapshot,
    otherOpenVariances,
    includeDrifted,
  });

  const extraCountedBinsBySku = new Map();
  for (const it of itemsWithBins) {
    if (it.source === 'manual') continue;
    const k = String(it.sku || '').toLowerCase();
    if (!extraCountedBinsBySku.has(k)) extraCountedBinsBySku.set(k, new Set());
    for (const b of it.bins || []) {
      if (b.bin_location) extraCountedBinsBySku.get(k).add(b.bin_location);
    }
  }

  return { session, variance, liveSnapshot, exportsLog, subsystem, extraCountedBinsBySku };
}

app.post('/api/sessions/:id/adjustment-preview', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.id);
    const includeDrifted = req.body?.includeDrifted === true;
    const { session, variance, liveSnapshot, exportsLog, subsystem, extraCountedBinsBySku } = await buildSessionVarianceContext(sessionId, { includeDrifted });
    // Auto-record baselines (ON CONFLICT DO NOTHING) for any SKU/bin that wasn't manually
    // snapshotted yet — protects against Zoho stock movement between Preview and Create IA.
    if (liveSnapshot.items && liveSnapshot.items.length) {
      await upsertBaselinesFromSnapshot(sessionId, session.warehouse_scope, liveSnapshot, {
        overwrite: false,
        extraCountedBinsBySku,
      });
    }
    const plannedBatches = packWholeItemBatches(variance.ready, MAX_IA_BATCH_LINES);
    res.json({
      session,
      captured_at: liveSnapshot.captured_at,
      subsystemPublicUrl: subsystem.publicUrl,
      planned_batch_count: plannedBatches.length,
      max_batch_lines: MAX_IA_BATCH_LINES,
      ...variance,
      exports: exportsLog,
    });
  } catch (ex) {
    if (ex.status) return res.status(ex.status).json({ error: ex.message });
    next(ex);
  }
});

app.post('/api/sessions/:id/create-adjustment', async (req, res, next) => {
  try {
    const sessionId = Number(req.params.id);
    const reasonCode = String(req.body?.reason_code || '').trim();
    if (!reasonCode) return res.status(400).json({ error: 'reason_code is required.' });
    const subReason = String(req.body?.sub_reason || '').trim();
    const accountLabel = String(req.body?.account_label || '').trim();
    const branch = String(req.body?.branch || '').trim();
    const adjustmentDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.adjustment_date || ''))
      ? String(req.body.adjustment_date)
      : new Date().toISOString().slice(0, 10);
    const notes = String(req.body?.notes || '').trim();
    const createdBy = String(req.body?.created_by || '').trim();
    const autoSubmit = req.body?.submit === true;
    const includeDrifted = req.body?.includeDrifted === true;
    const freezeSession = req.body?.freezeSession === true;

    const { session, variance, subsystem } = await buildSessionVarianceContext(sessionId, { includeDrifted });
    if (!variance.ready.length) {
      return res.status(400).json({ error: 'No unposted variance lines ready to create an Inventory Adjustment.' });
    }

    // Prevent creating a brand-new batch (new idempotency_key) for count rows that already have a
    // failed or pending export batch — forces Retry on the existing batch to prevent duplicate IAs.
    const readyBcIds = new Set(variance.ready.flatMap((l) => l.bin_count_ids || []).map(Number));
    const { rows: unresolvedExports } = await pool.query(
      `select id, batch_index, status, payload_json from adjustment_exports where session_id = $1 and status in ('pending', 'failed')`,
      [sessionId],
    );
    const overlapping = unresolvedExports.filter((ex) => {
      const p = typeof ex.payload_json === 'string' ? JSON.parse(ex.payload_json) : ex.payload_json;
      const ids = Array.isArray(p?._bin_count_ids) ? p._bin_count_ids.map(Number) : [];
      return ids.some((id) => readyBcIds.has(id));
    });
    if (overlapping.length) {
      const list = overlapping.map((ex) => `Batch #${ex.batch_index} (${ex.status})`).join(', ');
      return res.status(409).json({
        error: `Unresolved export ${list} already covers these count rows. Click Retry on that batch instead of creating a new batch.`,
        code: 'RETRY_EXISTING_EXPORT',
      });
    }

    const batches = packWholeItemBatches(variance.ready, MAX_IA_BATCH_LINES);
    const { rows: seqRows } = await pool.query(
      `select coalesce(max(batch_index), 0)::int as last_idx from adjustment_exports where session_id = $1`,
      [sessionId],
    );
    let nextBatchIndex = (seqRows[0]?.last_idx ?? 0) + 1;

    const whSlug = session.warehouse_scope.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const modePrefix = session.mode === 'eom_count' ? 'EOM' : 'CYC';
    const dateStamp = adjustmentDate.replace(/-/g, '');
    const results = [];

    for (let i = 0; i < batches.length; i++) {
      const batchLines = batches[i];
      const batchIndex = nextBatchIndex++;
      const idempotencyKey = `inv-count-s${session.id}-${whSlug}-b${batchIndex}`;
      const referenceNo = `${modePrefix}-${dateStamp}-S${session.id}-B${batchIndex}`;
      const batchNotes = [
        `${session.name} (${session.warehouse_scope}) — Batch ${i + 1}/${batches.length}`,
        notes,
      ].filter(Boolean).join(' · ');

      const payload = {
        idempotency_key: idempotencyKey,
        session_id: session.id,
        session_name: session.name,
        warehouse_name: session.warehouse_scope,
        reason_code: reasonCode,
        sub_reason: subReason,
        account_label: accountLabel,
        branch,
        adjustment_date: adjustmentDate,
        reference_no: referenceNo,
        notes: batchNotes,
        created_by: createdBy,
        submit: autoSubmit,
        has_drifted_lines: batchLines.some((l) => l.drifted === true),
        lines: batchLines.map((l) => ({
          sku: l.sku,
          zoho_item_id: l.zoho_item_id,
          item_name: l.item_name,
          bin_name: l.bin_location,
          zoho_storage_id: l.zoho_storage_id,
          qty: l.delta,
          bin_qty: Math.abs(l.delta),
          drifted: l.drifted === true,
        })),
      };

      const bcIds = [...new Set(batchLines.flatMap((l) => l.bin_count_ids || []))];
      const { rows: expRows } = await pool.query(
        `insert into adjustment_exports (session_id, warehouse, batch_index, idempotency_key, status, line_count, payload_json, created_by)
         values ($1, $2, $3, $4, 'pending', $5, $6, $7)
         returning id`,
        [session.id, session.warehouse_scope, batchIndex, idempotencyKey, batchLines.length, JSON.stringify({ ...payload, _bin_count_ids: bcIds }), createdBy],
      );
      const exportId = Number(expRows[0].id);

      try {
        const resp = await subsystem.createIa(payload);
        await pool.query(
          `update adjustment_exports
           set status = 'created', subsystem_request_id = $2, subsystem_request_no = $3, subsystem_status = $4, error_message = ''
           where id = $1`,
          [exportId, String(resp.request_id || ''), String(resp.request_no || ''), String(resp.status || '')],
        );
        // Stamp adjustment_export_id onto every bin_count row in this batch so they can never be double-posted
        if (bcIds.length) {
          await pool.query(
            `update bin_counts set adjustment_export_id = $2 where id = any($1::bigint[])`,
            [bcIds, exportId],
          );
        }
        results.push({
          ok: true,
          export_id: exportId,
          batch_index: batchIndex,
          idempotency_key: idempotencyKey,
          request_id: resp.request_id,
          request_no: resp.request_no,
          status: resp.status,
          auto_approved: !!resp.auto_approved,
          deferred_submit: !!resp.deferred_submit,
          line_count: resp.line_count,
          unresolved_lines: resp.unresolved_lines || [],
          check_summary: resp.check_summary || null,
        });
      } catch (ex) {
        await pool.query(
          `update adjustment_exports set status = 'failed', error_message = $2 where id = $1`,
          [exportId, ex.message || String(ex)],
        );
        results.push({
          ok: false,
          export_id: exportId,
          batch_index: batchIndex,
          idempotency_key: idempotencyKey,
          error: ex.message || String(ex),
          details: ex.details,
        });
      }
    }

    if (freezeSession && results.every((r) => r.ok)) {
      await pool.query(`update count_sessions set status = 'frozen' where id = $1 and status = 'open'`, [session.id]);
    }

    res.json({
      ok: results.every((r) => r.ok),
      subsystemPublicUrl: subsystem.publicUrl,
      batches: results,
    });
  } catch (ex) {
    if (/adjustment_exports_idempotency_key_key|idempotency_key/i.test(ex.message || '')) {
      return res.status(409).json({
        error: 'Another Inventory Adjustment creation is already in progress for this session. Refresh Preview and try again.',
      });
    }
    if (ex.status) return res.status(ex.status).json({ error: ex.message });
    next(ex);
  }
});

// Safe retry for a previously failed adjustment_exports batch (reuses its exact idempotency_key).
app.post('/api/adjustment-exports/:exportId/retry', async (req, res, next) => {
  try {
    const exportId = Number(req.params.exportId);
    const { rows } = await pool.query('select * from adjustment_exports where id = $1', [exportId]);
    if (!rows.length) return res.status(404).json({ error: 'Export record not found.' });
    const exp = rows[0];
    if (exp.status === 'created') {
      return res.json({
        ok: true,
        already_created: true,
        request_id: exp.subsystem_request_id,
        request_no: exp.subsystem_request_no,
        status: exp.subsystem_status,
      });
    }
    const subsystem = createSubsystemClient();
    const rawPayload = typeof exp.payload_json === 'string' ? JSON.parse(exp.payload_json) : exp.payload_json;
    const { _bin_count_ids: bcIds = [], ...payload } = rawPayload || {};
    if (Array.isArray(bcIds) && bcIds.length) {
      const { rows: bcStatus } = await pool.query(
        `select id, adjustment_export_id from bin_counts where id = any($1::bigint[])`,
        [bcIds.map(Number).filter(Number.isFinite)],
      );
      const alreadyPosted = bcStatus.filter((r) => r.adjustment_export_id != null && Number(r.adjustment_export_id) !== exportId);
      if (alreadyPosted.length) {
        return res.status(409).json({
          error: 'One or more count entries in this failed batch were already exported by another batch — retry blocked to prevent duplicate adjustments.',
          code: 'ALREADY_EXPORTED',
        });
      }
    }
    const resp = await subsystem.createIa(payload);
    await pool.query(
      `update adjustment_exports
       set status = 'created', subsystem_request_id = $2, subsystem_request_no = $3, subsystem_status = $4, error_message = ''
       where id = $1`,
      [exportId, String(resp.request_id || ''), String(resp.request_no || ''), String(resp.status || '')],
    );
    if (Array.isArray(bcIds) && bcIds.length) {
      await pool.query(`update bin_counts set adjustment_export_id = $2 where id = any($1::bigint[])`, [bcIds, exportId]);
    }
    res.json({
      ok: true,
      request_id: resp.request_id,
      request_no: resp.request_no,
      status: resp.status,
      auto_approved: !!resp.auto_approved,
      deferred_submit: !!resp.deferred_submit,
    });
  } catch (ex) {
    if (ex.status || ex.details || /Inventory Subsystem|Zoho/i.test(ex.message || '')) {
      return res.status(ex.status || 502).json({ error: ex.message || 'Retry failed.', details: ex.details });
    }
    next(ex);
  }
});

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Server error.' }); });

async function migrate() {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

export { app, migrate };

if (process.env.ITEM_CHECKER_NO_LISTEN !== '1') {
  migrate()
    .then(() => app.listen(PORT, () => console.log(`Listening on ${PORT}`)))
    .catch((ex) => { console.error('Migration failed:', ex); process.exit(1); });
}
