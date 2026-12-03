// v0.5 : registre en base de données, journal des webhooks, client HTTP commun.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sqlStore, webhookGuard, memoryStore, notchpayProvider, camerpayProvider, createVerifier, demoProvider, httpClient } from '../src/index.mjs';

test('webhook : signé et nouveau -> accepté ; rejoué -> ignoré (200) ; faux -> 401', async () => {
  const np = notchpayProvider({ publicKey: 'pk_test', webhookSecret: 's' });
  const body = JSON.stringify({ event: 'payment.complete', data: { reference: 'trx.1' } });
  const sig = crypto.createHmac('sha256', 's').update(body).digest('hex');
  const g = webhookGuard({ store: memoryStore() });
  const a = await g.accept({ provider: np, rawBody: body, signature: sig });
  assert.equal(a.ok, true);
  assert.equal(a.body.data.reference, 'trx.1');
  const b = await g.accept({ provider: np, rawBody: body, signature: sig });
  assert.deepEqual([b.ok, b.http], [false, 200]);
  assert.equal((await g.accept({ provider: np, rawBody: body, signature: '00' })).http, 401);
});

test('webhook CamerPay (champs signés) : le même webhook rejoué une heure plus tard est bloqué', async () => {
  const cp = camerpayProvider({ token: 't', webhookSecret: 'w' });
  const f = { uuid: 'u1', invoice_id: 'F1', status: 'completed', amount: '5000' };
  f.signature = crypto.createHmac('sha256', 'w').update('u1|F1|completed|5000').digest('hex');
  const g = webhookGuard();
  assert.equal((await g.accept({ provider: cp, fields: f })).ok, true);
  assert.equal((await g.accept({ provider: cp, fields: { ...f } })).ok, false);
});

// Mini base qui imite PostgreSQL pour les requêtes de sqlStore (clé primaire + ON CONFLICT DO NOTHING).
function fakePg() {
  const t = { kinyan_receipts: new Map(), kinyan_notes: new Map(), kinyan_webhooks: new Map() };
  return async (sql, p) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('CREATE')) return { rows: [] };
    if (s.startsWith('SELECT info')) return { rows: t.kinyan_receipts.has(p[0]) ? [{ info: t.kinyan_receipts.get(p[0]) }] : [] };
    if (s.startsWith('SELECT note')) return { rows: t.kinyan_notes.has(p[0]) ? [{ note: t.kinyan_notes.get(p[0]) }] : [] };
    if (s.startsWith('INSERT INTO kinyan_receipts')) { if (t.kinyan_receipts.has(p[0])) return { rows: [] }; t.kinyan_receipts.set(p[0], p[1]); return { rows: [{ ref_key: p[0] }] }; }
    if (s.startsWith('INSERT INTO kinyan_notes')) { t.kinyan_notes.set(p[0], p[1]); return { rows: [] }; }
    if (s.startsWith('INSERT INTO kinyan_webhooks')) { if (t.kinyan_webhooks.has(p[0])) return { rows: [] }; t.kinyan_webhooks.set(p[0], p[1]); return { rows: [{ event_key: p[0] }] }; }
    throw new Error('requête inattendue : ' + s);
  };
}

test('registre SQL : 5 caisses en même temps sur le même reçu, une seule livre', async () => {
  const store = sqlStore({ query: fakePg() });
  await store.init();
  const v = createVerifier({ provider: demoProvider(), store });
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => v.check({ reference: 'DEMO-OK-5000', expectedAmount: 5000 })));
  assert.equal(rs.filter(r => r.verdict === 'LIVRER').length, 1);
  assert.equal((await v.check({ reference: 'demo-ok 5000', expectedAmount: 5000 })).verdict, 'NE_PAS_LIVRER');
});

test('registre SQL : vrai PostgreSQL (PGlite) si installé, sinon ignoré', async (t) => {
  let PGlite;
  try { ({ PGlite } = await import('@electric-sql/pglite')); } catch { return t.skip('PGlite non installé'); }
  const db = new PGlite();
  const store = sqlStore({ query: (q, p) => db.query(q, p) });
  await store.init();
  assert.equal(await store.claim('ABC', { at: 'x' }), true);
  assert.equal(await store.claim('ABC', { at: 'y' }), false);
  assert.equal(await store.firstSeen('h1', 'notchpay'), true);
  assert.equal(await store.firstSeen('h1', 'notchpay'), false);
});

test('client HTTP commun : une coupure réseau lève une erreur (jamais un faux « échec »)', async () => {
  const call = httpClient({ baseUrl: 'https://x', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  await assert.rejects(() => call('GET', '/a'), /ECONNRESET/);
  const ok = httpClient({ baseUrl: 'https://x/', fetchImpl: async (u, o) => new Response(JSON.stringify({ u, h: o.headers }), { status: 200 }) });
  const r = await ok('GET', '/b', { headers: { 'X-T': '1' } });
  assert.equal(r.json.u, 'https://x/b');
  assert.equal(r.json.h['X-T'], '1');
});
