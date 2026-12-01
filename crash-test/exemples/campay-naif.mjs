// Intégration CamPay NAÏVE, telle qu'on en trouve souvent : elle marche en démo. NE PAS COPIER.
import http from 'node:http';

const CAMPAY = process.env.CAMPAY_URL || 'http://localhost:4010';
const USER = process.env.CAMPAY_USERNAME || 'app_user', PASS = process.env.CAMPAY_PASSWORD || 'app_pass';
const PORT = Number(process.env.PORT || 4030);
const orders = new Map(), byRef = new Map(), effects = new Map();
let token = null;                                               // ❌ jeton obtenu une fois, jamais renouvelé

async function getToken() {
  if (token) return token;
  const r = await fetch(`${CAMPAY}/api/token/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: USER, password: PASS }) });
  return token = (await r.json()).token;
}
const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
const send = (res, c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), path = url.pathname;

  if (req.method === 'POST' && path === '/pay') {
    const { orderId, amount, phone } = JSON.parse(await read(req));
    const o = orders.get(orderId);
    if (o && o.status === 'PAID') return send(res, 200, o);     // ❌ vérifier puis agir
    try {
      const r = await fetch(`${CAMPAY}/api/collect/`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Token ${await getToken()}` },
        body: JSON.stringify({ amount: String(amount), currency: 'XAF', from: phone, description: 'Commande' }) });   // ❌ pas d'external_reference
      if (r.status !== 200) return send(res, 502, { error: 'Paiement impossible' });
      const j = await r.json();
      orders.set(orderId, { orderId, status: 'PENDING', reference: j.reference }); byRef.set(j.reference, orderId);
      return send(res, 202, { status: 'PENDING' });
    } catch { return send(res, 502, { error: 'Erreur, réessayez' }); }
  }

  if (path === '/webhook') {
    const q = Object.fromEntries(url.searchParams);             // ❌ signature ignorée, statut et montant crus sur parole
    const o = orders.get(byRef.get(q.reference));
    if (o) {
      if (q.status === 'SUCCESSFUL') { o.status = 'PAID'; effects.set(o.orderId, (effects.get(o.orderId) || 0) + 1); }
      if (q.status === 'FAILED') o.status = 'FAILED';
    }
    return send(res, 200, {});
  }

  if (req.method === 'POST' && (path === '/_test/reconcile' || path === '/_test/force-expiry')) {
    for (const o of orders.values()) if (o.status === 'PENDING') o.status = 'EXPIRED';   // ❌ attente = échec
    return send(res, 200, {});
  }
  if (req.method === 'GET' && path.startsWith('/orders/')) return send(res, 200, orders.get(decodeURIComponent(path.split('/').pop())) || { status: 'INCONNU' });
  if (req.method === 'GET' && path.startsWith('/_test/effects/')) return send(res, 200, { count: effects.get(decodeURIComponent(path.split('/').pop())) || 0 });
  send(res, 404, {});
}).listen(PORT, () => console.log(`Intégration CamPay naïve sur http://localhost:${PORT}`));
