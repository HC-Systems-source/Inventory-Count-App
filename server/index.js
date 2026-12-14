import { readFileSync } from 'node:fs';
import compression from 'compression';
import cors from 'cors';
import express from 'express';
import { pool } from './db.js';

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE;
const FIELDS = ['item_name', 'sku', 'item_ref', 'warehouse', 'bin_location', 'category', 'physical_stock', 'active', 'source', 'notes'];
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
app.use(express.json({ limit: '5mb' }));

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

app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Server error.' }); });

async function migrate() {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

migrate()
  .then(() => app.listen(PORT, () => console.log(`Listening on ${PORT}`)))
  .catch((ex) => { console.error('Migration failed:', ex); process.exit(1); });
