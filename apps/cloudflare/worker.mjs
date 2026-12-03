// « Vérifie avant de livrer » sur Cloudflare Workers (offre gratuite), base Cloudflare D1.
//
//   GET  /                      page du commerçant
//   POST /api/verifier          { reference, montant, code } -> { verdict, raison, ... }
//   POST /webhooks/notchpay     notification Notch Pay (signature vérifiée, rejeu bloqué)
//   POST /webhooks/camerpay     notification CamerPay (champs signés)
//   GET  /api/stats             compteurs pour l'admin de leonelmaken.com (en-tête Authorization: Bearer <STATS_TOKEN>)
//   GET  /api/sante             « ok » (surveillance)
//
// Secrets (jamais dans le code) : wrangler secret put CODE_BOUTIQUE | STATS_TOKEN | NOTCHPAY_PUBLIC_KEY |
//   NOTCHPAY_WEBHOOK_SECRET | CAMERPAY_TOKEN | CAMERPAY_WEBHOOK_SECRET | CAMPAY_USERNAME | CAMPAY_PASSWORD
// Variable : FOURNISSEUR = demo | notchpay | campay | camerpay (wrangler.jsonc)
// Règle : hors mode démo, sans CODE_BOUTIQUE, le vérificateur refuse de répondre (il est sur Internet).
import page from '../verifie/index.html';
import { createVerifier, demoProvider, notchpayProvider, campayProvider, camerpayProvider, sqlStore, webhookGuard } from '../../src/index.mjs';

// Limites de l'offre gratuite Cloudflare (déc. 2026) : servent aux jauges de l'admin.
export const LIMITES_GRATUITES = { requetesParJour: 100000, ecrituresD1ParJour: 100000, lecturesD1ParJour: 5000000, tailleBaseOctets: 500 * 1024 * 1024 };

const STATS_SQL = `CREATE TABLE IF NOT EXISTS kinyan_stats (
  day TEXT NOT NULL, event TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, event))`;

let ready = null;                                  // schéma créé une fois par isolat
function setup(env) {
  const q = (t, p = []) => env.DB.prepare(t).bind(...p).all().then(r => ({ rows: r.results, meta: r.meta }));
  const store = sqlStore({ dialect: 'sqlite', query: q });
  ready ??= (async () => { await store.init(); await q(STATS_SQL); })().catch(e => { ready = null; throw e; });
  return { q, store };
}

const day = () => new Date().toISOString().slice(0, 10);
async function count(q, event) {
  try { await q('INSERT INTO kinyan_stats (day, event, n) VALUES (?1, ?2, 1) ON CONFLICT (day, event) DO UPDATE SET n = n + 1', [day(), event]); }
  catch { /* un compteur ne doit jamais bloquer une vérification */ }
}

function provider(env) {
  const mode = String(env.FOURNISSEUR || 'demo').toLowerCase();
  if (mode === 'notchpay') return notchpayProvider({ publicKey: env.NOTCHPAY_PUBLIC_KEY, webhookSecret: env.NOTCHPAY_WEBHOOK_SECRET });
  if (mode === 'campay') return campayProvider({ baseUrl: env.CAMPAY_URL || 'https://demo.campay.net', username: env.CAMPAY_USERNAME, password: env.CAMPAY_PASSWORD });
  if (mode === 'camerpay') return camerpayProvider({ token: env.CAMERPAY_TOKEN, webhookSecret: env.CAMERPAY_WEBHOOK_SECRET });
  return demoProvider();
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'" };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...HEADERS, 'content-type': 'application/json; charset=utf-8' } });

function sameSecret(a, b) {                       // comparaison à temps constant
  const x = new TextEncoder().encode(String(a || '')), y = new TextEncoder().encode(String(b || ''));
  if (x.length !== y.length || !y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// Anti-devinette, par isolat : 30 vérifications par minute et par adresse IP.
const hits = new Map();
function tooMany(ip) {
  const t = Date.now(), l = (hits.get(ip) || []).filter(x => t - x < 60_000);
  l.push(t); hits.set(ip, l);
  if (hits.size > 5000) hits.clear();
  return l.length > 30;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const mode = String(env.FOURNISSEUR || 'demo').toLowerCase();
    const { q, store } = setup(env);
    try { await ready; } catch { return json(503, { verdict: 'ATTENDRE', raison: 'Base indisponible. Ne livre pas encore, réessaie dans une minute.' }); }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      await count(q, 'page_vue');
      return new Response(page.replaceAll('__MODE__', mode), { headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } });
    }
    if (request.method === 'GET' && url.pathname === '/api/sante') return json(200, { ok: true, mode });

    if (request.method === 'POST' && url.pathname === '/api/verifier') {
      if (tooMany(request.headers.get('cf-connecting-ip') || 'x')) return json(429, { verdict: 'ATTENDRE', raison: 'Trop de vérifications. Patiente une minute.' });
      if (mode !== 'demo' && !env.CODE_BOUTIQUE) return json(503, { verdict: 'ATTENDRE', raison: 'Outil pas encore configuré (code boutique manquant).' });
      let b; try { b = await request.json(); } catch { return json(400, { verdict: 'NE_PAS_LIVRER', raison: 'Demande illisible.' }); }
      if (env.CODE_BOUTIQUE && !sameSecret(b.code, env.CODE_BOUTIQUE)) { await count(q, 'code_refuse'); return json(401, { verdict: 'NE_PAS_LIVRER', raison: 'Code boutique incorrect.' }); }
      const verifier = createVerifier({ provider: provider(env), store, maxAgeHours: Number(env.AGE_MAX_HEURES || 72) });
      const r = await verifier.check({ reference: String(b.reference || '').slice(0, 80), expectedAmount: String(b.montant || '').replace(/\s/g, ''), cashier: String(b.caisse || '').slice(0, 40) || null });
      await count(q, `verif_${r.verdict}`);
      return json(200, r);
    }

    const hook = /^\/webhooks\/(notchpay|camerpay)$/.exec(url.pathname);
    if (request.method === 'POST' && hook) {
      const name = hook[1];
      if (mode !== name) return json(404, { erreur: 'fournisseur non actif' });
      const p = provider(env), raw = await request.text(), guard = webhookGuard({ store });
      let v;
      if (name === 'camerpay') {
        let fields; try { fields = Object.fromEntries(new URLSearchParams(raw)); if (!fields.uuid) fields = JSON.parse(raw); } catch { fields = {}; }
        v = await guard.accept({ provider: p, fields, signature: request.headers.get('x-camerpay-signature') });
      } else v = await guard.accept({ provider: p, rawBody: raw, signature: request.headers.get('x-notch-signature') });
      await count(q, v.ok ? 'webhook_ok' : v.http === 200 ? 'webhook_rejoue' : 'webhook_refuse');
      return json(v.http, { recu: v.ok, raison: v.raison });
    }

    if (request.method === 'GET' && url.pathname === '/api/stats') {
      if (!env.STATS_TOKEN || !sameSecret((request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), env.STATS_TOKEN)) return json(401, { erreur: 'non autorisé' });
      const since = new Date(Date.now() - 29 * 86400_000).toISOString().slice(0, 10);
      const rows = (await q('SELECT day, event, n FROM kinyan_stats WHERE day >= ?1 ORDER BY day', [since])).rows;
      const size = (await q('SELECT COUNT(*) AS recus FROM kinyan_receipts')).meta?.size_after ?? null;
      const recus = (await q('SELECT COUNT(*) AS n FROM kinyan_receipts')).rows[0]?.n ?? 0;
      const today = rows.filter(r => r.day === day()).reduce((s, r) => s + r.n, 0);
      return json(200, { mode, jours: rows, aujourdhui: today, recusEnregistres: recus, tailleBaseOctets: size, limites: LIMITES_GRATUITES, genereLe: new Date().toISOString() });
    }

    return json(404, { erreur: 'introuvable' });
  },
};
