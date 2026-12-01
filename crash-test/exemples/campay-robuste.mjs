// Intégration CamPay ROBUSTE (exemple de référence). Parle le format CamPay : elle fonctionnerait
// contre la vraie API en changeant seulement CAMPAY_URL et les identifiants. En mémoire pour la démo.
import http from 'node:http';
import crypto from 'node:crypto';

const CAMPAY = process.env.CAMPAY_URL || 'http://localhost:4010';          // demo.campay.net en vrai
const USER = process.env.CAMPAY_USERNAME || 'app_user', PASS = process.env.CAMPAY_PASSWORD || 'app_pass';
const WKEY = process.env.CAMPAY_WEBHOOK_KEY || 'campay_webhook_key', PORT = Number(process.env.PORT || 4031);
const payments = new Map(), byOrder = new Map(), effects = new Map();
const OPEN = ['CREATED', 'PENDING', 'UNKNOWN'];

// ---- Authentification : jeton mis en cache, renouvelé avant expiration ou sur 401 ----
let token = null, tokenExp = 0;
async function auth(force = false) {
  if (!force && token && Date.now() < tokenExp - 30_000) return token;
  const r = await fetch(`${CAMPAY}/api/token/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASS }) });
  const j = await r.json(); token = j.token; tokenExp = Date.now() + j.expires_in * 1000; return token;
}
async function api(method, path, body) {
  for (const retry of [false, true]) {
    const r = await fetch(CAMPAY + path, { method, headers: { 'content-type': 'application/json', authorization: `Token ${await auth(retry)}` },
      body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401 && !retry) continue;          // 401 = rien n'a été créé : relancer est sûr
    return r;
  }
}

// ---- Machine à états ----
function transition(p, from, to) {
  if (!from.includes(p.status)) return false;
  p.status = to;
  if (to === 'PAID') effects.set(p.orderId, (effects.get(p.orderId) || 0) + 1);
  return true;
}
function apply(p, remote) {
  const amount = Number(remote.amount);
  if (!Number.isSafeInteger(amount) || amount !== p.amount || remote.currency !== p.currency) return transition(p, [...OPEN, 'EXPIRED'], 'NEEDS_REVIEW');
  if (remote.status === 'SUCCESSFUL') return transition(p, OPEN, 'PAID') || transition(p, ['EXPIRED'], 'NEEDS_REVIEW');
  if (remote.status === 'FAILED') return transition(p, OPEN, 'FAILED');
  if (remote.status === 'PENDING') return transition(p, ['CREATED', 'UNKNOWN'], 'PENDING');
}
async function resolve(p) {
  try {
    if (p.reference) { const r = await api('GET', `/api/transaction/${p.reference}/`); if (r.status === 200) apply(p, await r.json()); return; }
    // Pas de référence (réponse perdue) : chercher notre external_reference dans l'historique.
    // On NE relance JAMAIS la collecte : CamPay ne garantit pas le refus des doublons.
    const r = await api('POST', '/api/history/', {});
    const hit = r.status === 200 ? (await r.json()).data?.find(t => t.external_reference === p.id) : null;
    if (hit) { p.reference = hit.reference; apply(p, hit); }
  } catch { }
}
async function collect(p) {
  p.inflight = true;
  try {
    const r = await api('POST', '/api/collect/', { amount: String(p.amount), currency: p.currency, from: p.phone,
      description: `Commande ${p.orderId}`, external_reference: p.id });
    if (r.status === 200) { p.reference = (await r.json()).reference; transition(p, ['CREATED', 'UNKNOWN'], 'PENDING'); }
    else transition(p, ['CREATED'], 'FAILED');          // refus explicite (numéro, montant) : rien n'a été débité
  } catch { transition(p, ['CREATED'], 'UNKNOWN'); }   // timeout ≠ échec
  finally { p.inflight = false; }
}

// ---- Vérification de la signature de notification (JWT HS256, clé webhook de l'application) ----
function validSignature(jwt) {
  const parts = String(jwt || '').split('.'); if (parts.length !== 3) return false;
  try { if (JSON.parse(Buffer.from(parts[0], 'base64url')).alg !== 'HS256') return false; } catch { return false; }
  const expected = crypto.createHmac('sha256', WKEY).update(`${parts[0]}.${parts[1]}`).digest();
  const got = Buffer.from(parts[2], 'base64url');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
const send = (res, c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), path = url.pathname;

  if (req.method === 'POST' && path === '/pay') {
    const { orderId, amount, phone } = JSON.parse(await read(req));
    if (!Number.isSafeInteger(amount) || amount <= 0) return send(res, 400, { error: 'montant invalide' });
    let p = payments.get(byOrder.get(orderId));
    if (!p) {
      p = { id: crypto.randomUUID(), orderId, amount, currency: 'XAF', phone, status: 'CREATED', reference: null };
      payments.set(p.id, p); byOrder.set(orderId, p.id);       // réservation avant l'appel (SQL : INSERT ... ON CONFLICT DO NOTHING)
      await collect(p);
    } else if (!p.inflight && ['CREATED', 'UNKNOWN'].includes(p.status)) await resolve(p);
    return send(res, 202, { status: p.status });
  }

  if (path === '/webhook') {                                    // CamPay appelle l'URL configurée dans le tableau de bord
    const q = Object.fromEntries(url.searchParams);
    if (!validSignature(q.signature)) return send(res, 401, {});
    const p = payments.get(q.external_reference) || [...payments.values()].find(x => x.reference === q.reference);
    if (p) { if (!p.reference && q.external_reference === p.id) p.reference = q.reference; await resolve(p); }
    return send(res, 200, {});
  }

  if (req.method === 'POST' && path === '/_test/reconcile') {
    await Promise.all([...payments.values()].filter(p => OPEN.includes(p.status) || p.status === 'EXPIRED').map(resolve));
    return send(res, 200, {});
  }
  if (req.method === 'POST' && path === '/_test/force-expiry') {
    for (const p of [...payments.values()].filter(x => OPEN.includes(x.status))) { await resolve(p); transition(p, OPEN, 'EXPIRED'); }
    return send(res, 200, {});
  }
  if (req.method === 'GET' && path.startsWith('/orders/')) {
    const p = payments.get(byOrder.get(decodeURIComponent(path.split('/').pop())));
    return send(res, 200, { status: p ? p.status : 'INCONNU' });
  }
  if (req.method === 'GET' && path.startsWith('/_test/effects/')) return send(res, 200, { count: effects.get(decodeURIComponent(path.split('/').pop())) || 0 });
  send(res, 404, {});
}).listen(PORT, () => console.log(`Intégration CamPay robuste sur http://localhost:${PORT}`));
