// « Vérifie avant de livrer » sur Cloudflare Workers (offre gratuite), base Cloudflare D1.
//
//   GET  /                      page du commerçant
//   POST /api/verifier          { reference, montant, code } -> { verdict, raison, ... }
//   POST /webhooks/notchpay     notification Notch Pay (signature vérifiée, rejeu bloqué)
//   POST /webhooks/camerpay     notification CamerPay (champs signés)
//   GET  /api/stats             compteurs pour l'admin de leonelmaken.com (en-tête Authorization: Bearer <STATS_TOKEN>)
//   POST /api/releve/apprendre  l'IA propose les colonnes d'un relevé inconnu (code gérant)
//   POST /api/voix              le caissier dicte l'ID (Whisper sur Cloudflare Workers AI)
//   GET  /api/sante             « ok » (surveillance)
//
// Secrets (jamais dans le code) : wrangler secret put CODE_BOUTIQUE | STATS_TOKEN | NOTCHPAY_PUBLIC_KEY |
//   NOTCHPAY_WEBHOOK_SECRET | CAMERPAY_TOKEN | CAMERPAY_WEBHOOK_SECRET | CAMPAY_USERNAME | CAMPAY_PASSWORD | CODE_GERANT
// Variable : FOURNISSEUR = demo | releve | notchpay | campay | camerpay (wrangler.jsonc)
// Mode « releve » : le gérant importe son relevé MoMo (POST /api/releve, code gérant), la caisse vérifie les ID.
// Règle : hors mode démo, sans CODE_BOUTIQUE, le vérificateur refuse de répondre (il est sur Internet).
import page from '../verifie/index.html';
import { createVerifier, demoProvider, notchpayProvider, campayProvider, camerpayProvider, sqlStore, webhookGuard,
  recognizeStatement, canonicalId, statementProvider, money, toDecimal, csvSignatures, proposeColonnes, transcrire, idDepuisVoix } from '../../src/index.mjs';

const ROLES = ['id', 'date', 'time', 'amount', 'credit', 'debit', 'currency', 'status', 'direction'];
// Plafonds quotidiens de l'IA : l'offre gratuite Cloudflare donne 10 000 « neurons » par jour pour tout le compte.
const PLAFOND_IA = { ia_apprendre: 30, ia_voix: 300 };

const DEVISES = new Set(['XAF', 'XOF', 'EUR', 'USD', 'CAD', 'GBP']);

// Limites de l'offre gratuite Cloudflare (déc. 2026) : servent aux jauges de l'admin.
export const LIMITES_GRATUITES = { requetesParJour: 100000, ecrituresD1ParJour: 100000, lecturesD1ParJour: 5000000, tailleBaseOctets: 500 * 1024 * 1024 };

const STATS_SQL = `CREATE TABLE IF NOT EXISTS kinyan_stats (
  day TEXT NOT NULL, event TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, event))`;
// Lignes de relevé : ni nom ni numéro de téléphone, seulement ce qui sert à vérifier.
const RELEVE_SQL = `CREATE TABLE IF NOT EXISTS kinyan_releve (
  transaction_id TEXT PRIMARY KEY, at TEXT NOT NULL, montant TEXT NOT NULL, devise TEXT NOT NULL,
  sens TEXT NOT NULL, type TEXT, doublon INTEGER NOT NULL DEFAULT 0, importe_le TEXT NOT NULL)`;
// Modèles de relevés appris (IA + validation du gérant), retrouvés par leur ligne d'en-tête.
const PROFILS_SQL = `CREATE TABLE IF NOT EXISTS kinyan_profils (
  signature TEXT PRIMARY KEY, label TEXT NOT NULL, colonnes TEXT NOT NULL, valide_le TEXT NOT NULL)`;

let ready = null;                                  // schéma créé une fois par isolat
function setup(env) {
  const q = (t, p = []) => env.DB.prepare(t).bind(...p).all().then(r => ({ rows: r.results, meta: r.meta }));
  const store = sqlStore({ dialect: 'sqlite', query: q });
  ready ??= (async () => { await store.init(); await q(STATS_SQL); await q(RELEVE_SQL); await q(PROFILS_SQL); })().catch(e => { ready = null; throw e; });
  return { q, store };
}

const day = () => new Date().toISOString().slice(0, 10);
async function count(q, event) {
  try { await q('INSERT INTO kinyan_stats (day, event, n) VALUES (?1, ?2, 1) ON CONFLICT (day, event) DO UPDATE SET n = n + 1', [day(), event]); }
  catch { /* un compteur ne doit jamais bloquer une vérification */ }
}

async function plafond(q, event) {
  const n = (await q('SELECT n FROM kinyan_stats WHERE day = ?1 AND event = ?2', [day(), event])).rows[0]?.n ?? 0;
  return n >= PLAFOND_IA[event];
}

function provider(env, q) {
  const mode = String(env.FOURNISSEUR || 'demo').toLowerCase();
  if (mode === 'releve') return statementProvider({ find: async id => {
    const r = (await q('SELECT * FROM kinyan_releve WHERE transaction_id = ?1', [id])).rows[0];
    return r ? { transactionId: r.transaction_id, at: r.at, sens: r.sens, doublon: !!r.doublon, amount: money(r.montant, r.devise) } : null;
  } });
  if (mode === 'notchpay') return notchpayProvider({ publicKey: env.NOTCHPAY_PUBLIC_KEY, webhookSecret: env.NOTCHPAY_WEBHOOK_SECRET });
  if (mode === 'campay') return campayProvider({ baseUrl: env.CAMPAY_URL || 'https://demo.campay.net', username: env.CAMPAY_USERNAME, password: env.CAMPAY_PASSWORD });
  if (mode === 'camerpay') return camerpayProvider({ token: env.CAMERPAY_TOKEN, webhookSecret: env.CAMERPAY_WEBHOOK_SECRET });
  return demoProvider();
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; worker-src 'self'; frame-ancestors 'none'" };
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

// Durées de conservation (affichées sur /confidentialite) : à changer ici ET sur la page.
export const CONSERVATION = { releveJours: 90, recusJours: 395, webhooksJours: 90, statsJours: 400 };

async function purger(env) {
  const { q } = setup(env);
  await ready;
  const avant = j => `-${j} days`;
  await q("DELETE FROM kinyan_releve WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)", [avant(CONSERVATION.releveJours)]);
  await q("DELETE FROM kinyan_receipts WHERE claimed_at < datetime('now', ?1)", [avant(CONSERVATION.recusJours)]);
  await q("DELETE FROM kinyan_notes WHERE updated_at < datetime('now', ?1)", [avant(CONSERVATION.recusJours)]);
  await q("DELETE FROM kinyan_webhooks WHERE received_at < datetime('now', ?1)", [avant(CONSERVATION.webhooksJours)]);
  await q("DELETE FROM kinyan_stats WHERE day < date('now', ?1)", [avant(CONSERVATION.statsJours)]);
}

export default {
  // Chaque nuit : on efface ce qui a dépassé sa durée de conservation.
  async scheduled(_event, env, ctx) { ctx.waitUntil(purger(env)); },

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
      // la démo est publique : pas de code boutique pour elle
      if (mode !== 'demo' && env.CODE_BOUTIQUE && !sameSecret(b.code, env.CODE_BOUTIQUE)) { await count(q, 'code_refuse'); return json(401, { verdict: 'NE_PAS_LIVRER', raison: 'Code boutique incorrect.' }); }
      const verifier = createVerifier({ provider: provider(env, q), store, maxAgeHours: Number(env.AGE_MAX_HEURES || 72) });
      const devise = DEVISES.has(String(b.devise || '').toUpperCase()) ? String(b.devise).toUpperCase() : 'XAF';
      const r = await verifier.check({ reference: String(b.reference || '').slice(0, 80), expectedAmount: String(b.montant || '').replace(/\s/g, '').replace(',', '.'), currency: devise, cashier: String(b.caisse || '').slice(0, 40) || null });
      if (mode === 'releve' && r.statut === 'INCONNU') {
        const id = canonicalId(b.reference);
        const row = (await q('SELECT sens, doublon FROM kinyan_releve WHERE transaction_id = ?1', [id])).rows[0];
        if (row) {                                              // dans le relevé, mais pas un vrai paiement reçu
          Object.assign(r, { statut: row.doublon ? 'DOUBLON' : 'ENVOYE', raison: row.doublon
            ? 'Cet ID apparaît plusieurs fois avec des montants différents dans tes relevés. Ne livre pas, vérifie dans ton appli MoMo.'
            : "Cet ID est un argent SORTI de ton compte (achat, retrait, transfert), pas un paiement reçu. Ne livre pas." });
          await count(q, `verif_${r.verdict}`);
          return json(200, r);
        }
        // pas (encore) dans le relevé : on attend, on ne refuse pas
        const last = (await q('SELECT MAX(importe_le) AS t FROM kinyan_releve')).rows[0]?.t;
        const h = last ? new Date(last).toLocaleString('fr-FR', { timeZone: 'Africa/Douala', dateStyle: 'short', timeStyle: 'short' }) : null;
        Object.assign(r, { verdict: 'ATTENDRE', statut: 'PAS_DANS_LE_RELEVE', raison: h
          ? `Cet ID n'est pas dans le dernier relevé importé (${h}). Ne livre pas encore : télécharge un relevé à jour et importe-le.`
          : 'Aucun relevé importé pour le moment. Le gérant doit importer le relevé MoMo.' });
      }
      await count(q, `verif_${r.verdict}`);
      return json(200, r);
    }

    if (request.method === 'POST' && url.pathname === '/api/releve') {
      if (mode !== 'releve') return json(404, { erreur: 'mode relevé non actif' });
      if (tooMany('releve-' + (request.headers.get('cf-connecting-ip') || 'x'))) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
      if (!env.CODE_GERANT) return json(503, { erreur: 'Code gérant pas encore configuré.' });
      let b; try { b = await request.json(); } catch { return json(400, { erreur: 'Demande illisible.' }); }
      if (!sameSecret(b.code, env.CODE_GERANT)) { await count(q, 'code_refuse'); return json(401, { erreur: 'Code gérant incorrect.' }); }
      const texte = String(b.texte || '');
      if (texte.length > 2_000_000) return json(413, { erreur: 'Relevé trop long : prends une période plus courte.' });
      // Kinyan reconnaît seul le modèle, puis contrôle le document. Seul un document CONFORME est enregistré.
      // Les noms ne sont jamais enregistrés (PDF : déjà retirés dans le navigateur ; CSV : non stockés).
      const m = b.meta && typeof b.meta === 'object' ? b.meta : {};
      const meta = { producer: String(m.producer ?? ''), creator: String(m.creator ?? ''), modDate: m.modDate ? String(m.modDate) : null,
        eof: Number(m.eof) || 1, pages: Number(m.pages) || 0, textChars: Number(m.textChars) || texte.length };
      // Modèle CSV : proposé à l'instant (colonnes) ou déjà appris (table des profils, retrouvé par l'en-tête).
      let colonnes = null, label = null, signature = null;
      if (b.format === 'csv') {
        const sigs = csvSignatures(texte);
        if (b.colonnes && typeof b.colonnes === 'object') {
          colonnes = Object.fromEntries(Object.entries(b.colonnes).filter(([k, v]) => ROLES.includes(k) && typeof v === 'string' && v.length <= 80));
          label = String(b.label || 'Relevé appris').slice(0, 50);
          const idNorm = colonnes.id ? colonnes.id.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : '';
          signature = sigs.find(x => x.split('|').includes(idNorm)) || null;
        } else if (sigs.length) {
          const marks = sigs.map((_, i) => `?${i + 1}`).join(',');
          const p = (await q(`SELECT * FROM kinyan_profils WHERE signature IN (${marks}) LIMIT 1`, sigs)).rows[0];
          if (p) { colonnes = JSON.parse(p.colonnes); label = p.label; }
        }
      }
      const rec = recognizeStatement({ kind: b.format === 'csv' ? 'csv' : 'pdf', text: texte, meta, colonnes, label,
        defaultCurrency: DEVISES.has(String(b.devise || '').toUpperCase()) ? String(b.devise).toUpperCase() : 'XAF', offset: 60 });
      const controles = rec.controles.map(({ nom, ok, detail }) => ({ nom, ok, detail }));
      if (rec.statut !== 'CONFORME') { await count(q, 'releve_refuse'); return json(422, { statut: rec.statut, profil: rec.profil?.label, erreur: rec.raison, controles }); }
      const rows = rec.rows, ignored = [];
      const now = new Date().toISOString();
      if (b.valider && colonnes && signature)                 // le gérant a validé le modèle proposé : on le retient
        await q('INSERT INTO kinyan_profils (signature, label, colonnes, valide_le) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (signature) DO UPDATE SET label = excluded.label, colonnes = excluded.colonnes, valide_le = excluded.valide_le',
          [signature, label, JSON.stringify(colonnes), now]);
      // Conservation limitée : aucune ligne de relevé plus vieille que la durée affichée n'est importée.
      const limite = new Date(Date.now() - CONSERVATION.releveJours * 86400_000).toISOString();
      const ins = env.DB.prepare(`INSERT INTO kinyan_releve (transaction_id, at, montant, devise, sens, type, doublon, importe_le)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT (transaction_id) DO UPDATE SET importe_le = excluded.importe_le,
          doublon = CASE WHEN kinyan_releve.montant <> excluded.montant OR kinyan_releve.sens <> excluded.sens THEN 1 ELSE kinyan_releve.doublon | excluded.doublon END`);
      const aGarder = rows.filter(r => r.at >= limite);
      const res = aGarder.length ? await env.DB.batch(aGarder.map(r => ins.bind(r.transactionId, r.at, toDecimal(r.amount), r.amount.currency, r.sens, r.type, r.doublon ? 1 : 0, now))) : [];
      await count(q, 'releve_importe');
      const dates = rows.map(r => r.at).sort();
      return json(200, { statut: rec.statut, profil: rec.profil.label, controles, lignes: rows.length, recus: rows.filter(r => r.sens === 'recu').length, ignorees: ignored.length,
        ecritures: res.reduce((n, x) => n + (x.meta?.changes || 0), 0), du: dates[0], au: dates.at(-1) });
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

    // L'IA propose le rôle des colonnes d'un relevé inconnu. Elle ne reçoit que l'en-tête et le TYPE des cellules.
    if (request.method === 'POST' && url.pathname === '/api/releve/apprendre') {
      if (mode !== 'releve') return json(404, { erreur: 'mode relevé non actif' });
      if (!env.AI) return json(503, { erreur: 'IA non branchée.' });
      if (tooMany('ia-' + (request.headers.get('cf-connecting-ip') || 'x'))) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
      let b; try { b = await request.json(); } catch { return json(400, { erreur: 'Demande illisible.' }); }
      if (!env.CODE_GERANT || !sameSecret(b.code, env.CODE_GERANT)) return json(401, { erreur: 'Code gérant incorrect.' });
      if (await plafond(q, 'ia_apprendre')) return json(429, { erreur: "L'IA a assez travaillé aujourd'hui. Réessaie demain." });
      const entete = Array.isArray(b.entete) ? b.entete.map(x => String(x).slice(0, 60)).slice(0, 40) : [];
      const types = Array.isArray(b.types) ? b.types.slice(0, 3).map(r => (Array.isArray(r) ? r : []).map(x => String(x).slice(0, 16)).slice(0, 40)) : [];
      await count(q, 'ia_apprendre');
      const p = await proposeColonnes({ ai: env.AI, entete, types });
      return json(p.ok ? 200 : 422, p);
    }

    // Voix : le caissier dicte l'ID. On renvoie le texte compris et l'ID ; la page l'affiche, le caissier vérifie.
    if (request.method === 'POST' && url.pathname === '/api/voix') {
      if (!env.AI) return json(503, { erreur: 'IA non branchée.' });
      if (tooMany('voix-' + (request.headers.get('cf-connecting-ip') || 'x'))) return json(429, { erreur: 'Trop d\'essais. Patiente une minute.' });
      let b; try { b = await request.json(); } catch { return json(400, { erreur: 'Demande illisible.' }); }
      if (mode !== 'demo' && env.CODE_BOUTIQUE && !sameSecret(b.code, env.CODE_BOUTIQUE)) return json(401, { erreur: 'Code boutique incorrect.' });
      const audio = String(b.audio || '');
      if (!audio || audio.length > 1_500_000) return json(413, { erreur: 'Enregistrement vide ou trop long (10 secondes maximum).' });
      if (await plafond(q, 'ia_voix')) return json(429, { erreur: 'La voix est en pause jusqu\'à demain. Tape l\'ID.' });
      await count(q, 'ia_voix');
      try { const texte = await transcrire({ ai: env.AI, audioBase64: audio }); return json(200, { texte, id: idDepuisVoix(texte) }); }
      catch { return json(502, { erreur: "Je n'ai pas compris. Répète plus près du téléphone, ou tape l'ID." }); }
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
