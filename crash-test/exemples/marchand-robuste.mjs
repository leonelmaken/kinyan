// Appli marchande ROBUSTE : applique les 7 règles. En mémoire pour la démo ; en production,
// chaque « réservation » ci-dessous est une requête SQL atomique (INSERT ... ON CONFLICT DO NOTHING, UPDATE ... WHERE status IN (...)).
import http from 'node:http';
import crypto from 'node:crypto';

const SIM = process.env.SIM_URL || 'http://localhost:4010', KEY = process.env.API_KEY || 'test_key';
const SECRET = process.env.SECRET || 'whsec_test', PORT = Number(process.env.PORT || 4021), SELF = `http://localhost:${PORT}`;
const payments = new Map(), byOrder = new Map(), effects = new Map();
const OPEN = ['CREATED', 'PENDING', 'UNKNOWN'];

const H = { 'content-type': 'application/json', 'x-api-key': KEY };
const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
const send = (res, c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

// Transition conditionnelle : ne change l'état que s'il est dans `from` (règle 6). Synchrone = atomique en Node.
function transition(p, from, to) {
  if (!from.includes(p.status)) return false;
  p.status = to;
  if (to === 'PAID') effects.set(p.orderId, (effects.get(p.orderId) || 0) + 1);   // effet métier une seule fois
  return true;
}

// Appliquer un statut LU chez le fournisseur (jamais celui d'un message reçu).
function apply(p, remote) {
  if (!p.reference) p.reference = remote.reference;
  if (remote.amount !== p.amount || remote.currency !== p.currency) return transition(p, [...OPEN, 'EXPIRED'], 'NEEDS_REVIEW');
  if (remote.status === 'SUCCESSFUL') return transition(p, OPEN, 'PAID') || transition(p, ['EXPIRED'], 'NEEDS_REVIEW');
  if (remote.status === 'FAILED') return transition(p, OPEN, 'FAILED');
  if (remote.status === 'PENDING') return transition(p, ['CREATED', 'UNKNOWN'], 'PENDING');
}

async function readRemote(p) {
  const url = p.reference ? `${SIM}/v1/transactions/${p.reference}` : `${SIM}/v1/transactions?external_reference=${p.id}`;
  const r = await fetch(url, { headers: H });
  return r.status === 200 ? r.json() : null;
}

async function collect(p) {
  p.inflight = true;
  try {
    const r = await fetch(`${SIM}/v1/collect`, { method: 'POST', headers: H, body: JSON.stringify({ amount: p.amount, currency: p.currency,
      phone: p.phone, external_reference: p.id, callback_url: `${SELF}/webhook` }) });   // p.id = identifiant idempotent (règle 2)
    const j = await r.json();
    if (r.status === 202) { p.reference = j.reference; transition(p, ['CREATED', 'UNKNOWN'], 'PENDING'); }
    else if (r.status === 409) await resolve(p);
  } catch { transition(p, ['CREATED'], 'UNKNOWN'); }        // timeout ≠ échec : on ne sait pas
  finally { p.inflight = false; }
}

async function resolve(p) {                                  // résoudre un statut incertain
  try { const remote = await readRemote(p); if (remote) apply(p, remote); } catch { }
}

http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;

  if (req.method === 'POST' && path === '/pay') {
    const { orderId, amount, phone } = JSON.parse(await read(req));
    if (!Number.isSafeInteger(amount) || amount <= 0) return send(res, 400, { error: 'montant invalide' });
    let p = payments.get(byOrder.get(orderId));
    if (!p) {                                                // réservation atomique AVANT l'appel (faille 1)
      p = { id: crypto.randomUUID(), orderId, amount, currency: 'XAF', phone, status: 'CREATED', reference: null };
      payments.set(p.id, p); byOrder.set(orderId, p.id);
      await collect(p);
    } else if (!p.inflight && ['CREATED', 'UNKNOWN'].includes(p.status)) {
      await resolve(p);                                      // nouveau clic = vérification, jamais un 2e appel
    }
    return send(res, 202, { status: p.status });
  }

  if (req.method === 'POST' && path === '/webhook') {
    const raw = await read(req);
    const expected = crypto.createHmac('sha256', SECRET).update(raw).digest();
    const got = Buffer.from(String(req.headers['x-signature'] || ''), 'hex');
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return send(res, 401, {});   // règle 4
    const b = JSON.parse(raw);
    const p = payments.get(b.external_reference) || [...payments.values()].find(x => x.reference === b.reference);
    if (p) { if (!p.reference) p.reference = b.reference; await resolve(p); }   // relire chez le fournisseur
    return send(res, 200, {});
  }

  if (req.method === 'POST' && path === '/_test/reconcile') {        // job de rapprochement (règle 5)
    await Promise.all([...payments.values()].filter(p => OPEN.includes(p.status) || p.status === 'EXPIRED').map(resolve));
    return send(res, 200, {});
  }

  if (req.method === 'POST' && path === '/_test/force-expiry') {     // expiration : lire d'abord (faille 3)
    for (const p of [...payments.values()].filter(x => OPEN.includes(x.status))) {
      await resolve(p);
      transition(p, OPEN, 'EXPIRED');
    }
    return send(res, 200, {});
  }

  if (req.method === 'GET' && path.startsWith('/orders/')) {
    const p = payments.get(byOrder.get(decodeURIComponent(path.split('/').pop())));
    return send(res, 200, { status: p ? p.status : 'INCONNU' });
  }
  if (req.method === 'GET' && path.startsWith('/_test/effects/')) return send(res, 200, { count: effects.get(decodeURIComponent(path.split('/').pop())) || 0 });
  send(res, 404, {});
}).listen(PORT, () => console.log(`Marchand robuste sur ${SELF}`));
