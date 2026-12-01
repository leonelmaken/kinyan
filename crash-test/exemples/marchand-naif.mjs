// Appli marchande NAÏVE : le code « qui marche en démo ». Sert à montrer ce que le simulateur détecte.
// NE PAS COPIER. Chaque commentaire ❌ correspond à une faille réelle courante.
import http from 'node:http';

const SIM = process.env.SIM_URL || 'http://localhost:4010', KEY = process.env.API_KEY || 'test_key';
const PORT = Number(process.env.PORT || 4020), SELF = `http://localhost:${PORT}`;
const orders = new Map(), byRef = new Map(), effects = new Map();

const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
const send = (res, c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;

  if (req.method === 'POST' && path === '/pay') {
    const { orderId, amount, phone } = JSON.parse(await read(req));
    const o = orders.get(orderId);
    if (o && o.status === 'PAID') return send(res, 200, o);           // ❌ vérifier puis agir, sans verrou
    try {
      const r = await fetch(`${SIM}/v1/collect`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': KEY },
        body: JSON.stringify({ amount, currency: 'XAF', phone, callback_url: `${SELF}/webhook` }) });   // ❌ pas d'identifiant idempotent
      const j = await r.json();
      orders.set(orderId, { orderId, amount, status: 'PENDING', reference: j.reference });
      byRef.set(j.reference, orderId);
      return send(res, 202, { status: 'PENDING' });
    } catch { return send(res, 502, { error: 'Erreur, réessayez' }); }  // ❌ timeout traité comme un échec
  }

  if (req.method === 'POST' && path === '/webhook') {
    const b = JSON.parse(await read(req));                              // ❌ aucune vérification de signature
    const o = orders.get(byRef.get(b.reference));
    if (o) {
      if (b.status === 'SUCCESSFUL') { o.status = 'PAID'; effects.set(o.orderId, (effects.get(o.orderId) || 0) + 1); } // ❌ on croit le message, effet répété
      if (b.status === 'FAILED') o.status = 'FAILED';                   // ❌ un état final peut changer
    }
    return send(res, 200, {});
  }

  if (req.method === 'POST' && (path === '/_test/reconcile' || path === '/_test/force-expiry')) {
    for (const o of orders.values()) if (o.status === 'PENDING') o.status = 'EXPIRED';   // ❌ « en attente trop longtemps = échoué »
    return send(res, 200, {});
  }

  if (req.method === 'GET' && path.startsWith('/orders/')) return send(res, 200, orders.get(decodeURIComponent(path.split('/').pop())) || { status: 'INCONNU' });
  if (req.method === 'GET' && path.startsWith('/_test/effects/')) return send(res, 200, { count: effects.get(decodeURIComponent(path.split('/').pop())) || 0 });
  send(res, 404, {});
}).listen(PORT, () => console.log(`Marchand naïf sur ${SELF}`));
