import pg from 'pg';

const { Pool } = pg;

// pg returns bigint (OID 20) columns as JS strings by default, to avoid precision loss
// above 2^53. This app's ids and the sync_state.version counter never get remotely close
// to that, and the client compares/keys on them as numbers (e.g. sync.snapshot's Map,
// built from these rows, is keyed by id) — a stringified id silently breaks that lookup,
// since Map.get() doesn't coerce "95" to 95. Parse bigint as a number everywhere instead.
pg.types.setTypeParser(20, (val) => parseInt(val, 10));

// Railway's Postgres plugin injects DATABASE_URL automatically into any service
// attached to it in the same project. If deploy logs show SSL handshake errors
// (rather than auth/connection errors), set PGSSLMODE=disable on the service.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
});

// An idle client losing its connection (network blip, DB restart) emits 'error' on the
// pool; without a listener Node treats it as uncaught and kills the whole process.
pool.on('error', (err) => console.error('Unexpected idle Postgres client error:', err.message));
