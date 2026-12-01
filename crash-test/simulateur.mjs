// Faux fournisseur mobile money qui reproduit les pannes réelles. Node 18+, aucune dépendance.
// Deux dialectes :
//   generic : API simple (/v1/collect, /v1/transactions/...), notification POST signée HMAC-SHA256
//   campay  : imite l'API CamPay (/api/token/, /api/collect/, /api/transaction/{ref}/), notification GET signée JWT HS256
// API de pilotage (lanceur de scénarios uniquement) : /_admin/*  — identique pour tous les dialectes.
import http from 'node:http';
import crypto from 'node:crypto';

const b64u = b => Buffer.from(b).toString('base64url');
export function signJwtHS256(payload, key) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), body = b64u(JSON.stringify(payload));
  return `${head}.${body}.${crypto.createHmac('sha256', key).update(`${head}.${body}`).digest('base64url')}`;
}

export function startSimulator(opts = {}) {
  const { port = 4010, dialect = 'generic', secret = 'whsec_test', apiKey = 'test_key',
    username = 'app_user', password = 'app_pass', webhookKey = 'campay_webhook_key', webhookUrl = null,
    tokenTtlSec = 3600, dedupeExternalReference = dialect === 'generic' } = opts;

  const tx = new Map(), byExt = new Map(), plans = new Map(), queries = new Map(), tokens = new Map();
  const view = t => ({ reference: t.reference, external_reference: t.external_reference, amount: t.reportedAmount ?? t.amount,
    currency: t.currency, phone: t.phone, status: t.status });
  const campayView = t => ({ reference: t.reference, external_reference: t.external_reference, status: t.status,
    amount: t.reportedAmount ?? t.amount, currency: t.currency, operator: t.operator, code: t.code,
    operator_reference: t.status === 'SUCCESSFUL' ? t.operatorRef : null, description: t.description });
  const operatorOf = phone => /^2376(9|5[5-9])/.test(phone) ? 'ORANGE' : 'MTN';

  async function deliver(t, { status, amount, forge = false } = {}) {
    try {
      if (dialect === 'campay') {
        const target = webhookUrl || t.callback_url; if (!target) return;
        const v = { ...campayView(t), ...(status ? { status } : {}), ...(amount ? { amount } : {}) };
        const sig = signJwtHS256({ iat: Math.floor(Date.now() / 1000) }, forge ? 'mauvaise_cle' : webhookKey);
        const qs = new URLSearchParams(Object.entries({ ...v, signature: sig }).filter(([, x]) => x != null).map(([k, x]) => [k, String(x)]));
        await fetch(`${target}${target.includes('?') ? '&' : '?'}${qs}`, { method: 'GET' });
      } else {
        if (!t.callback_url) return;
        const body = JSON.stringify({ event: 'transaction.updated', ...view(t), ...(status ? { status } : {}), ...(amount ? { amount } : {}) });
        const sig = forge ? 'f'.repeat(64) : crypto.createHmac('sha256', secret).update(body).digest('hex');
        await fetch(t.callback_url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sig }, body });
      }
    } catch { }
  }

  function settleLater(t) {
    const p = t.plan;
    if (p.manual) return;
    setTimeout(() => {
      t.status = p.outcome || 'SUCCESSFUL';
      if (p.webhook === 'none') return;
      setTimeout(() => deliver(t), p.webhookDelayMs || 0);
    }, p.approveAfterMs ?? 150);
  }

  function create({ amount, currency, phone, external_reference, callback_url, description }) {
    const plan = plans.get(phone) || {};
    const t = { reference: (dialect === 'campay' ? '' : 'sim_') + crypto.randomUUID(), external_reference: external_reference || null,
      amount, currency: currency || 'XAF', phone, callback_url, description, status: 'PENDING', plan, reportedAmount: plan.reportedAmount,
      operator: operatorOf(phone), code: 'CP' + Date.now().toString().slice(-10), operatorRef: String(Math.floor(1e9 + Math.random() * 9e9)) };
    tx.set(t.reference, t);
    if (t.external_reference && !byExt.has(t.external_reference)) byExt.set(t.external_reference, t.reference);
    settleLater(t);
    return t;
  }

  const readRaw = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
  const read = async req => { try { return JSON.parse((await readRaw(req)) || '{}'); } catch { return null; } };
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const countQuery = t => queries.set(t.reference, (queries.get(t.reference) || 0) + 1);

  async function generic(req, res, url, path) {
    if (req.headers['x-api-key'] !== apiKey) return send(res, 401, { error: 'INVALID_API_KEY' });
    if (req.method === 'POST' && path === '/v1/collect') {
      const b = await read(req);
      if (!b || !Number.isSafeInteger(b.amount) || b.amount <= 0) return send(res, 400, { error: 'INVALID_AMOUNT' });
      if (!/^2376\d{8}$/.test(String(b.phone))) return send(res, 400, { error: 'INVALID_PHONE' });
      if (dedupeExternalReference && b.external_reference && byExt.has(b.external_reference))
        return send(res, 409, { error: 'DUPLICATE_REFERENCE', reference: byExt.get(b.external_reference) });
      const t = create(b);
      if (t.plan.dropResponses > 0) { t.plan.dropResponses--; return req.socket.destroy(); }
      return send(res, 202, view(t));
    }
    if (req.method === 'GET' && path === '/v1/transactions') {
      const ref = byExt.get(url.searchParams.get('external_reference'));
      return ref ? send(res, 200, view(tx.get(ref))) : send(res, 404, { error: 'NOT_FOUND' });
    }
    if (req.method === 'GET' && path.startsWith('/v1/transactions/')) {
      const t = tx.get(path.split('/').pop()); if (!t) return send(res, 404, { error: 'NOT_FOUND' });
      countQuery(t); return send(res, 200, view(t));
    }
    send(res, 404, { error: 'NOT_FOUND' });
  }

  async function campay(req, res, url, path) {
    if (req.method === 'POST' && path === '/api/token/') {
      const b = await read(req);
      if (!b || b.username !== username || b.password !== password) return send(res, 400, { message: 'Invalid credentials' });
      const token = crypto.randomBytes(20).toString('hex');
      tokens.set(token, Date.now() + tokenTtlSec * 1000);
      return send(res, 200, { token, expires_in: tokenTtlSec });
    }
    const m = /^Token (\S+)$/.exec(req.headers.authorization || '');
    if (!m || !tokens.has(m[1]) || tokens.get(m[1]) < Date.now()) return send(res, 401, { detail: 'Invalid or expired token.' });

    if (req.method === 'POST' && path === '/api/collect/') {
      const b = await read(req);
      const amount = Number(b?.amount);
      if (!b || !/^\d+$/.test(String(b.amount)) || amount <= 0) return send(res, 400, { message: 'Invalid amount', error_code: 'ER201' });
      if (!/^2376\d{8}$/.test(String(b.from))) return send(res, 400, { message: 'Invalid phone number. Ensure the number starts with the country code. e.g 237xxxxxxxxx', error_code: 'ER101' });
      if (dedupeExternalReference && b.external_reference && byExt.has(b.external_reference))
        return send(res, 400, { message: 'Duplicate external reference', error_code: 'ER_DUPLICATE' });
      const t = create({ amount, currency: b.currency, phone: String(b.from), external_reference: b.external_reference, description: b.description });
      if (t.plan.dropResponses > 0) { t.plan.dropResponses--; return req.socket.destroy(); }
      return send(res, 200, { reference: t.reference, ussd_code: t.operator === 'MTN' ? '*126#' : '#150*50#', operator: t.operator });
    }
    if (req.method === 'GET' && path.startsWith('/api/transaction/')) {
      const t = tx.get(path.split('/').filter(Boolean).pop()); if (!t) return send(res, 404, { message: 'Not found' });
      countQuery(t); return send(res, 200, campayView(t));
    }
    if (req.method === 'POST' && path === '/api/history/') {          // forme supposée, voir README (à confirmer)
      return send(res, 200, { data: [...tx.values()].map(campayView) });
    }
    send(res, 404, { message: 'Not found' });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), path = url.pathname;

    if (path.startsWith('/_admin/')) {
      if (req.method === 'POST' && path === '/_admin/plan') { const b = await read(req); plans.set(b.phone, { ...b.plan }); return send(res, 200, {}); }
      if (req.method === 'GET' && path.startsWith('/_admin/phone/')) {
        const phone = path.split('/').pop(), list = [...tx.values()].filter(t => t.phone === phone);
        return send(res, 200, { transactions: list.map(view), debits: list.filter(t => t.status === 'SUCCESSFUL').length,
          queries: list.reduce((s, t) => s + (queries.get(t.reference) || 0), 0) });
      }
      if (req.method === 'POST' && path === '/_admin/settle') {
        const b = await read(req), t = tx.get(b.reference); if (!t) return send(res, 404, {});
        t.status = b.status; if (b.webhook !== false) await deliver(t); return send(res, 200, view(t));
      }
      if (req.method === 'POST' && path === '/_admin/webhook') {
        const b = await read(req), t = tx.get(b.reference); if (!t) return send(res, 404, {});
        const n = b.times || 1, o = { status: b.status, amount: b.amount, forge: !!b.forge };
        if (b.concurrent) await Promise.all(Array.from({ length: n }, () => deliver(t, o)));
        else for (let i = 0; i < n; i++) await deliver(t, o);
        return send(res, 200, {});
      }
      if (req.method === 'POST' && path === '/_admin/expire-tokens') { tokens.clear(); return send(res, 200, {}); }
      return send(res, 404, {});
    }
    return dialect === 'campay' ? campay(req, res, url, path) : generic(req, res, url, path);
  });

  return new Promise(resolve => server.listen(port, () => resolve({ server, close: () => new Promise(r => server.close(r)) })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 4010), dialect = process.env.DIALECT || 'generic';
  await startSimulator({ port, dialect, webhookUrl: process.env.WEBHOOK_URL || null });
  console.log(`Simulateur mobile money (${dialect}) sur http://localhost:${port}`);
}
