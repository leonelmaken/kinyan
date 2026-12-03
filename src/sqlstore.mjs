// Registre en base de données, pour plusieurs caisses ou plusieurs serveurs.
// Kinyan reste sans dépendance : tu lui passes TA fonction de requête, par exemple celle du paquet `pg` :
//
//   import pg from 'pg';
//   const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
//   const store = sqlStore({ query: (text, params) => pool.query(text, params) });
//   await store.init();                       // crée les tables si besoin
//   const verifier = createVerifier({ provider, store });
//
// La garantie « un reçu ne sert qu'une fois » vient de la base elle-même (clé primaire + ON CONFLICT DO NOTHING),
// pas du code : deux caisses qui valident le même reçu à la même milliseconde, une seule gagne.
// Écrit pour PostgreSQL. SQLite (3.24+) accepte aussi ON CONFLICT ; les « $1 » deviennent alors « ? ».

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kinyan_receipts (
  ref_key    TEXT PRIMARY KEY,
  info       JSONB NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kinyan_notes (
  ref_key    TEXT PRIMARY KEY,
  note       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kinyan_webhooks (
  event_key   TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`;

// Même schéma pour SQLite / Cloudflare D1 (dialect: 'sqlite').
export const SCHEMA_SQLITE = SCHEMA_SQL.replaceAll('JSONB', 'TEXT').replaceAll('TIMESTAMPTZ', 'TEXT').replaceAll('DEFAULT now()', 'DEFAULT CURRENT_TIMESTAMP');

// dialect 'postgres' (défaut) ou 'sqlite' (Cloudflare D1, SQLite 3.35+ : ON CONFLICT et RETURNING).
// Cloudflare D1 :  sqlStore({ dialect: 'sqlite', query: (t, p) => env.DB.prepare(t).bind(...p).all().then(r => ({ rows: r.results })) })
export function sqlStore({ query: rawQuery, dialect = 'postgres', schema }) {
  if (typeof rawQuery !== 'function') throw new Error('sqlStore : passe une fonction query(text, params)');
  const sqlite = dialect === 'sqlite';
  schema ??= sqlite ? SCHEMA_SQLITE : SCHEMA_SQL;
  const query = sqlite ? (t, p) => rawQuery(t.replace(/\$(\d+)/g, '?$1').replaceAll('now()', 'CURRENT_TIMESTAMP'), p) : rawQuery;
  const rows = r => r?.rows ?? r ?? [];
  const parse = v => (typeof v === 'string' ? JSON.parse(v) : v);
  return {
    async init() { for (const stmt of schema.split(';').map(x => x.trim()).filter(Boolean)) await query(stmt, []); },
    async get(key) {
      const r = rows(await query('SELECT info FROM kinyan_receipts WHERE ref_key = $1', [key]));
      return r[0] ? parse(r[0].info) : null;
    },
    async claim(key, info) {
      const r = rows(await query('INSERT INTO kinyan_receipts (ref_key, info) VALUES ($1, $2) ON CONFLICT (ref_key) DO NOTHING RETURNING ref_key', [key, JSON.stringify(info)]));
      return r.length === 1;
    },
    async getNote(key) {
      const r = rows(await query('SELECT note FROM kinyan_notes WHERE ref_key = $1', [key]));
      return r[0] ? parse(r[0].note) : null;
    },
    async setNote(key, note) {
      const old = (await this.getNote(key)) || {};
      await query('INSERT INTO kinyan_notes (ref_key, note) VALUES ($1, $2) ON CONFLICT (ref_key) DO UPDATE SET note = EXCLUDED.note, updated_at = now()',
        [key, JSON.stringify({ ...old, ...note })]);
    },
    // Journal des webhooks : true la première fois, false si déjà vu (rejeu).
    async firstSeen(eventKey, provider) {
      const r = rows(await query('INSERT INTO kinyan_webhooks (event_key, provider) VALUES ($1, $2) ON CONFLICT (event_key) DO NOTHING RETURNING event_key', [eventKey, provider]));
      return r.length === 1;
    },
  };
}
