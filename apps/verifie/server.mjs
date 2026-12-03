#!/usr/bin/env node
// « Vérifie avant de livrer » — petit serveur sans dépendance.
// Lancer :  node --env-file=.env apps/verifie/server.mjs   (ou sans .env : mode démo)
// Les clés restent dans TON .env, sur TA machine. Elles ne partent jamais vers le navigateur.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createVerifier, fileStore, demoProvider, campayProvider, notchpayProvider } from '../../src/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// Une valeur du .env peut porter un commentaire en fin de ligne : « demo   # ... » -> « demo ».
const env = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, String(v).replace(/\s+#.*$/, '').trim()]));
const PROVIDER = (env.FOURNISSEUR || 'demo').toLowerCase();

function makeProvider() {
  if (PROVIDER === 'notchpay') return notchpayProvider({ publicKey: env.NOTCHPAY_PUBLIC_KEY });
  if (PROVIDER === 'campay') return campayProvider({ baseUrl: env.CAMPAY_URL || 'https://demo.campay.net',
    username: env.CAMPAY_USERNAME, password: env.CAMPAY_PASSWORD });
  if (PROVIDER === 'demo') return demoProvider();
  throw new Error(`FOURNISSEUR inconnu : ${PROVIDER} (demo, campay ou notchpay)`);
}

fs.mkdirSync(path.join(here, 'data'), { recursive: true });
const verifier = createVerifier({ provider: makeProvider(),
  store: fileStore(path.join(here, 'data', `references-utilisees-${PROVIDER}.json`)),
  maxAgeHours: Number(env.AGE_MAX_HEURES || 72) });

const page = fs.readFileSync(path.join(here, 'index.html'), 'utf8').replaceAll('__MODE__', PROVIDER);
const CODE = env.CODE_BOUTIQUE || '';
const HOST = env.HOST || '127.0.0.1';
// Ouvert au réseau (téléphones de la boutique) sans code = n'importe qui sur le Wi-Fi peut tester des références.
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && CODE.length < 4) {
  console.error('Refus de démarrer : HOST ouvre le serveur au réseau. Mets CODE_BOUTIQUE (4 caractères minimum) dans ton .env.');
  process.exit(1);
}
const sameCode = c => { const a = Buffer.from(String(c || '')), b = Buffer.from(CODE); return a.length === b.length && crypto.timingSafeEqual(a, b); };

// Anti-devinette : 30 vérifications par minute et par appareil.
const hits = new Map();
const tooMany = ip => { const t = Date.now(), list = (hits.get(ip) || []).filter(x => t - x < 60_000); list.push(t); hits.set(ip, list); return list.length > 30; };
setInterval(() => { const t = Date.now(); for (const [ip, l] of hits) if (!l.some(x => t - x < 60_000)) hits.delete(ip); }, 60_000).unref();

const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) return send(res, 200, page, 'text/html; charset=utf-8');
  if (req.method === 'POST' && req.url === '/api/verifier') {
    if (tooMany(req.socket.remoteAddress)) return send(res, 429, { verdict: 'ATTENDRE', raison: 'Trop de vérifications. Patiente une minute.' });
    let raw = ''; for await (const c of req) { raw += c; if (raw.length > 4096) return send(res, 413, {}); }
    let b; try { b = JSON.parse(raw); } catch { return send(res, 400, { verdict: 'NE_PAS_LIVRER', raison: 'Demande illisible.' }); }
    if (CODE && !sameCode(b.code)) return send(res, 401, { verdict: 'NE_PAS_LIVRER', raison: 'Code boutique incorrect.' });
    const r = await verifier.check({ reference: b.reference, expectedAmount: b.montant, cashier: String(b.caisse || '').slice(0, 40) || null });
    console.log(new Date().toISOString(), r.verdict, String(b.reference).slice(0, 40));
    return send(res, 200, r);
  }
  send(res, 404, { erreur: 'introuvable' });
}).listen(Number(env.PORT || 4321), HOST, function () {
  const a = this.address();
  console.log(`Vérifie avant de livrer — mode ${PROVIDER} — http://${a.address}:${a.port}`);
  if (PROVIDER === 'demo') console.log('Essaie : DEMO-OK-5000 (5000 F), DEMO-ATTENTE, DEMO-ECHEC, DEMO-VIEUX, ou une référence inventée.');
});
